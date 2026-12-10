import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isAuthorized } from '../_shared/auth.ts';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
// Photon (données OpenStreetMap) : Nominatim renvoie 403 aux IP de Supabase
const PHOTON_CONFIG = {
    baseUrl: 'https://photon.komoot.io',
    userAgent: 'BRM-Cycling-Map-Explorer/1.0',
    rateLimit: 1000,
    maxRetries: 3
};
// Configuration pour l'auto-invocation récursive
const MAX_RECURSION_DEPTH = 100; // Max 100 itérations = 3000 brevets max
// Géoplateforme (IGN) : géocodeur officiel français, sans clé, utilisé en premier pour les départs en France
const GEOPF_URL = 'https://data.geopf.fr/geocodage/search';
// Photon indisponible (429, 403 aux IP de Supabase, 5xx, réseau) : erreur temporaire, les brevets
// concernés ne sont pas marqués comme échoués, la prochaine synchro les reprendra
class PhotonUnavailableError extends Error {}
async function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
// Table de normalisation des noms de pays (multi-langues) vers code ISO
const COUNTRY_CODES: Record<string, string> = {
    'switzerland': 'ch', 'suisse': 'ch', 'schweiz': 'ch', 'svizzera': 'ch',
    'germany': 'de', 'allemagne': 'de', 'deutschland': 'de',
    'italy': 'it', 'italie': 'it', 'italia': 'it',
    'spain': 'es', 'espagne': 'es', 'españa': 'es',
    'belgium': 'be', 'belgique': 'be', 'belgië': 'be',
    'netherlands': 'nl', 'pays-bas': 'nl', 'nederland': 'nl',
    'austria': 'at', 'autriche': 'at', 'österreich': 'at',
    'portugal': 'pt', 'united kingdom': 'gb', 'royaume-uni': 'gb',
    'russia': 'ru', 'russie': 'ru', 'russland': 'ru',
    'philippines': 'ph',
    'ireland': 'ie', 'irlande': 'ie',
    'cambodia': 'kh', 'cambodge': 'kh',
    'china': 'cn', 'chine': 'cn',
    'india': 'in', 'inde': 'in',
    'japan': 'jp', 'japon': 'jp',
    'south korea': 'kr', 'corée du sud': 'kr',
    'australia': 'au', 'australie': 'au',
    'canada': 'ca',
    'united states': 'us', 'états-unis': 'us', 'usa': 'us',
    'brazil': 'br', 'brésil': 'br',
};

function areSameCountry(a: string, b: string): boolean {
    const la = a.toLowerCase().trim();
    const lb = b.toLowerCase().trim();
    if (la === lb) return true;
    const codeA = COUNTRY_CODES[la];
    const codeB = COUNTRY_CODES[lb];
    return !!(codeA && codeB && codeA === codeB);
}

function normalize(text: string): string {
    return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// Cherche la commune puis retient celle du bon département (plusieurs communes portent le même nom)
async function geocodeFrenchCity(city: string, department: string | null) {
    try {
        const response = await fetch(`${GEOPF_URL}?q=${encodeURIComponent(city)}&type=municipality&limit=10`);
        if (!response.ok) {
            console.error(`Géoplateforme error for ${city}: ${response.status} ${response.statusText}`);
            return null;
        }
        const { features } = await response.json();
        const wantedDepartment = department ? normalize(department) : null;
        const match = (features || []).find((feature) => {
            const { name, context } = feature.properties;
            if (normalize(name || '') !== normalize(city)) return false;
            // context : "46, Lot, Occitanie"
            return !wantedDepartment || (context || '').split(',').some((part) => normalize(part) === wantedDepartment);
        });
        if (!match) return null;
        const [lon, lat] = match.geometry.coordinates;
        return { latitude: lat, longitude: lon };
    } catch (error) {
        console.error(`Géoplateforme unreachable for ${city}:`, error);
        return null;
    }
}

async function geocodeAddress(city, department, country, region, photonAvailable) {
    // Ne pas géocoder sans ville : on obtiendrait le centre du pays, inutile
    if (!city || city === 'Pas encore déterminée') {
        console.warn('Skipping geocoding: no city provided');
        return null;
    }
    if (country && areSameCountry(country, 'France')) {
        const coords = await geocodeFrenchCity(city, department);
        if (coords) return coords;
    }
    if (!photonAvailable) {
        throw new PhotonUnavailableError(`Photon unavailable, skipping ${city}`);
    }
    // Construire la requête avec uniquement les parties non-nulles
    const addressParts = [city];

    // Si departement est en fait le nom du pays (ex: BRM suisses avec departement="Switzerland"),
    // utiliser region (canton) à la place et ne pas ajouter pays pour éviter les contradictions
    // (ex: Konstanz est en Allemagne mais le BRM est rattaché à la Suisse)
    if (department && country && areSameCountry(department, country)) {
        if (region) addressParts.push(region);
    } else {
        if (department) addressParts.push(department);
        if (country) addressParts.push(country);
    }
    if (addressParts.length === 0) {
        console.warn('No address information available for geocoding');
        return null;
    }
    const searchQuery = addressParts.join(', ');
    const encodedQuery = encodeURIComponent(searchQuery);
    for (let attempt = 1; attempt <= PHOTON_CONFIG.maxRetries; attempt++) {
        try {
            if (attempt > 1) {
                await delay(PHOTON_CONFIG.rateLimit * Math.pow(2, attempt - 1));
            } else {
                await delay(PHOTON_CONFIG.rateLimit);
            }
            const response = await fetch(`${PHOTON_CONFIG.baseUrl}/api/?q=${encodedQuery}&limit=1`, {
                headers: {
                    'User-Agent': PHOTON_CONFIG.userAgent
                }
            });
            if (response.status === 429) {
                if (attempt < PHOTON_CONFIG.maxRetries) continue;
                throw new PhotonUnavailableError(`Rate limited on ${searchQuery}`);
            }
            if (!response.ok) {
                // 403 (IP bloquée), 5xx : ce n'est pas une adresse introuvable
                throw new PhotonUnavailableError(`Photon API error for ${searchQuery}: ${response.status} ${response.statusText}`);
            }
            const { features } = await response.json();
            if (!features || features.length === 0) {
                console.warn(`No coordinates found for address: ${searchQuery}`);
                return null;
            }
            // GeoJSON : [longitude, latitude]
            const [lon, lat] = features[0].geometry.coordinates;
            return {
                latitude: lat,
                longitude: lon
            };
        } catch (error) {
            if (error instanceof PhotonUnavailableError) throw error;
            console.error(`Error geocoding ${searchQuery} (attempt ${attempt}):`, error);
            if (attempt === PHOTON_CONFIG.maxRetries) {
                throw new PhotonUnavailableError(`Photon unreachable for ${searchQuery}`);
            }
        }
    }
    return null;
}
Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', {
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-admin-password'
            }
        });
    }
    if (!(await isAuthorized(req))) {
        return new Response(JSON.stringify({ success: false, error: 'Unauthorized' }), {
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Content-Type': 'application/json'
            },
            status: 401
        });
    }
    try {
        console.log('🔵 Starting geocode-all-brevets function');
        // Parse query params
        const url = new URL(req.url);
        const limit = parseInt(url.searchParams.get('limit') || '30');
        const year = url.searchParams.get('year');
        const depth = parseInt(url.searchParams.get('depth') || '1');
        // photon=off : un lot précédent a trouvé Photon indisponible, on ne traite plus que la France (Géoplateforme)
        let photonAvailable = url.searchParams.get('photon') !== 'off';
        const franceOnly = !photonAvailable;
        console.log(`🔵 Batch depth: ${depth}/${MAX_RECURSION_DEPTH}, limit: ${limit}, photon: ${photonAvailable ? 'on' : 'off'}`);
        // Initialize Supabase client
        const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
        // Get brevets without coordinates, with at least ville_depart, and not yet tried
        let query = supabase.from('brevets').select('id, ville_depart, departement, pays, region').is('latitude', null).is('last_geocoding_try', null).not('ville_depart', 'is', null).neq('ville_depart', 'Pas encore déterminée').limit(limit);
        if (franceOnly) {
            query = query.eq('pays', 'France');
        }
        if (year) {
            const yearStart = `${year}-01-01`;
            const yearEnd = `${year}-12-31`;
            query = query.gte('date_brevet', yearStart).lte('date_brevet', yearEnd);
        }
        const { data: brevets, error: fetchError } = await query;
        if (fetchError) {
            throw new Error(`Failed to fetch brevets: ${fetchError.message}`);
        }
        if (!brevets || brevets.length === 0) {
            console.log('🟢 No brevets to geocode - all done!');
            return new Response(JSON.stringify({
                success: true,
                message: 'No brevets to geocode',
                stats: {
                    batch_depth: depth,
                    processed_in_batch: 0,
                    geocoded: 0,
                    errors: 0,
                    remaining_to_geocode: 0,
                    next_batch_triggered: false
                }
            }), {
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                }
            });
        }
        console.log(`🔵 Found ${brevets.length} brevets to geocode`);
        let geocodedCount = 0;
        let errorCount = 0;
        const errorSamples = [];
        const now = new Date().toISOString();
        let skippedCount = 0;
        for (const brevet of brevets) {
            try {
                const coords = await geocodeAddress(brevet.ville_depart, brevet.departement, brevet.pays, brevet.region, photonAvailable);
                if (coords) {
                    // Succès : mettre à jour les coordonnées + last_geocoding_try
                    const { error: updateError } = await supabase.from('brevets').update({
                        latitude: coords.latitude,
                        longitude: coords.longitude,
                        last_geocoding_try: now
                    }).eq('id', brevet.id);
                    if (updateError) {
                        console.error(`Error updating brevet ${brevet.id}:`, updateError);
                        errorCount++;
                        if (errorSamples.length < 3) {
                            errorSamples.push(`Brevet ${brevet.id}: ${updateError.message}`);
                        }
                    } else {
                        geocodedCount++;
                        console.log(`✅ Geocoded brevet ${brevet.id}`);
                    }
                } else {
                    // Échec : marquer last_geocoding_try pour ne pas réessayer
                    await supabase.from('brevets').update({
                        last_geocoding_try: now
                    }).eq('id', brevet.id);
                    errorCount++;
                    if (errorSamples.length < 3) {
                        errorSamples.push(`Brevet ${brevet.id}: No coordinates found for ${brevet.ville_depart}, ${brevet.departement}`);
                    }
                }
            } catch (error) {
                if (error instanceof PhotonUnavailableError) {
                    // Brevet laissé tel quel (non marqué) ; on poursuit le lot pour les départs en France
                    if (photonAvailable) console.warn(`⚠️ ${error.message}, Photon disabled for the rest of the run`);
                    photonAvailable = false;
                    skippedCount++;
                    continue;
                }
                // Erreur : marquer last_geocoding_try pour ne pas réessayer
                await supabase.from('brevets').update({
                    last_geocoding_try: now
                }).eq('id', brevet.id);
                console.error(`Error processing brevet ${brevet.id}:`, error);
                errorCount++;
                if (errorSamples.length < 3) {
                    errorSamples.push(`Brevet ${brevet.id}: ${error instanceof Error ? error.message : 'Unknown error'}`);
                }
            }
        }
        // Vérifier s'il reste des brevets à géocoder (sans coordonnées ET jamais essayé)
        let remainingQuery = supabase
            .from('brevets')
            .select('id', { count: 'exact', head: true })
            .is('latitude', null)
            .is('last_geocoding_try', null)
            .not('ville_depart', 'is', null)
            .neq('ville_depart', 'Pas encore déterminée');
        // Sans Photon, seuls les départs en France peuvent encore être traités par les lots suivants
        if (!photonAvailable) {
            remainingQuery = remainingQuery.eq('pays', 'France');
        }
        const { count: remainingCount } = await remainingQuery;
        const remaining = remainingCount || 0;
        // Un lot qui n'a rien traité (tout est en attente de Photon) ne doit pas se relancer en boucle
        const madeProgress = geocodedCount + errorCount > 0;
        let nextBatchTriggered = false;
        // Auto-invocation récursive si nécessaire
        if (remaining > 0 && depth < MAX_RECURSION_DEPTH && madeProgress) {
            const nextUrl = `${SUPABASE_URL}/functions/v1/geocode-all-brevets?limit=${limit}&depth=${depth + 1}${photonAvailable ? '' : '&photon=off'}`;
            console.log(`🔵 Triggering next batch (depth ${depth + 1}), ${remaining} brevets remaining...`);
            fetch(nextUrl, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                    'Content-Type': 'application/json'
                }
            }).catch(err => console.error('🔴 Failed to trigger next batch:', err));
            nextBatchTriggered = true;
        } else if (remaining > 0 && madeProgress) {
            console.log(`⚠️ Max recursion depth reached (${MAX_RECURSION_DEPTH}), ${remaining} brevets still remaining`);
        }
        const result = {
            success: true,
            message: `Geocoded ${geocodedCount} out of ${brevets.length} brevets`,
            stats: {
                batch_depth: depth,
                processed_in_batch: brevets.length,
                geocoded: geocodedCount,
                errors: errorCount,
                remaining_to_geocode: remaining,
                skipped_photon_unavailable: skippedCount,
                rate_limited: !photonAvailable,
                next_batch_triggered: nextBatchTriggered
            },
            errorSamples: errorSamples.length > 0 ? errorSamples : undefined
        };
        console.log('🟢 Geocoding batch completed:', result);
        return new Response(JSON.stringify(result), {
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            }
        });
    } catch (error) {
        console.error('🔴 Error in geocode-all-brevets:', error);
        return new Response(JSON.stringify({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        }), {
            status: 500,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            }
        });
    }
});
