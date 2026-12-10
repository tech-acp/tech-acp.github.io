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
// Open-Meteo (données GeoNames) : gratuit, sans clé, ne connaît que les noms de villes.
// Utilisé avant Photon pour les départs hors de France
const OPEN_METEO_URL = 'https://geocoding-api.open-meteo.com/v1/search';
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

// Nom de pays (anglais, français, allemand, espagnol, italien) → code ISO, construit à partir d'Intl
const COUNTRY_ALIASES: Record<string, string> = {
    'usa': 'us', 'uk': 'gb', 'czech republic': 'cz', 'hong kong': 'hk', 'macau': 'mo', 'russia': 'ru', 'south korea': 'kr'
};
function normalizeCountry(name: string): string {
    return normalize(name).replace(/\b(the|and|et|und|y|e)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
const COUNTRY_NAME_TO_ISO: Map<string, string> = (() => {
    const map = new Map<string, string>();
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const locale of ['en', 'fr', 'de', 'es', 'it']) {
        const names = new Intl.DisplayNames([locale], { type: 'region', fallback: 'none' });
        for (const a of letters) {
            for (const b of letters) {
                const name = names.of(a + b);
                if (name) map.set(normalizeCountry(name), (a + b).toLowerCase());
            }
        }
    }
    for (const [name, code] of Object.entries({ ...COUNTRY_CODES, ...COUNTRY_ALIASES })) {
        map.set(normalizeCountry(name), code);
    }
    return map;
})();

// Abréviations de régions utilisées par les calendriers américain et australien
const REGION_ABBREVIATIONS: Record<string, Record<string, string>> = {
    us: {
        AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
        DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
        IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
        MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
        NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
        NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
        RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
        VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming'
    },
    au: {
        NSW: 'New South Wales', VIC: 'Victoria', QLD: 'Queensland', WA: 'Western Australia', SA: 'South Australia',
        TAS: 'Tasmania', ACT: 'Australian Capital Territory', NT: 'Northern Territory'
    }
};

// "Gävleborgs Län" et "Gävleborg", "Moscow region" et "Moscow" désignent la même région
function normalizeRegion(name: string): string {
    return normalize(name).replace(/\b(region|lan|kommun|county|prefecture|province|oblast|state|district)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function regionsMatch(a: string, b: string): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    // Inclusion seulement pour des noms assez longs ("lot" ne doit pas valider "charlotte")
    return Math.min(a.length, b.length) >= 5 && (a.includes(b) || b.includes(a));
}

// Cherche la ville dans le pays indiqué. Quand la région ou le département sont renseignés, ils doivent
// confirmer le résultat ; sinon on ne retient qu'une ville qui domine nettement ses homonymes.
// Dans le doute on ne renvoie rien : Photon prend le relais
async function geocodeWithOpenMeteo(city: string, country: string | null, region: string | null, department: string | null) {
    const countryCode = country ? COUNTRY_NAME_TO_ISO.get(normalizeCountry(country)) : null;
    if (!countryCode) return null;
    try {
        const response = await fetch(`${OPEN_METEO_URL}?name=${encodeURIComponent(city)}&countryCode=${countryCode.toUpperCase()}&count=10&language=en&format=json`);
        if (!response.ok) {
            console.error(`Open-Meteo error for ${city}: ${response.status} ${response.statusText}`);
            return null;
        }
        const { results } = await response.json();
        const wantedName = normalize(city);
        const population = (result) => result.population || 0;
        const hasWantedName = (result) => normalize(result.name || '') === wantedName;
        // Lieux habités du bon pays (ni quartiers PPLX, ni montagnes ou aéroports), portant ce nom ; un autre
        // nom n'est admis que pour une grande ville (Bangalore → Bengaluru), et seulement si la région le confirme
        const candidates = (results || []).filter((result) => {
            if ((result.country_code || '').toLowerCase() !== countryCode) return false;
            const featureCode = result.feature_code || '';
            if (!featureCode.startsWith('PPL') || featureCode === 'PPLX') return false;
            const isMajor = /^PPL(A|A2|C)$/.test(featureCode) || population(result) >= 50000;
            return hasWantedName(result) || isMajor;
        }).sort((a, b) => population(b) - population(a));
        if (candidates.length === 0) return null;

        const abbreviations = REGION_ABBREVIATIONS[countryCode] || {};
        const hints = [region, department]
            .filter((hint) => hint && COUNTRY_NAME_TO_ISO.get(normalizeCountry(hint)) !== countryCode)
            .flatMap((hint) => hint.split('/'))
            .map((hint) => normalizeRegion(abbreviations[hint.trim().toUpperCase()] || hint))
            .filter(Boolean);
        let match = null;
        if (hints.length > 0) {
            match = candidates.find((result) =>
                [result.admin1, result.admin2].some((admin) =>
                    admin && hints.some((hint) => regionsMatch(normalizeRegion(admin), hint))));
        } else {
            const [first, second] = candidates.filter(hasWantedName);
            const dominates = first && population(first) >= 1000 && (!second || population(first) >= 5 * population(second));
            if (dominates) match = first;
        }
        if (!match) return null;
        return { latitude: match.latitude, longitude: match.longitude };
    } catch (error) {
        console.error(`Open-Meteo unreachable for ${city}:`, error);
        return null;
    }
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
    } else {
        const coords = await geocodeWithOpenMeteo(city, country, region, department);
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
        // photon=off : un lot précédent a trouvé Photon indisponible, inutile de le réessayer à chaque lot
        let photonAvailable = url.searchParams.get('photon') !== 'off';
        // skip : brevets laissés en attente de Photon par les lots précédents (non marqués, donc
        // toujours renvoyés par la requête) ; on les saute pour traiter les suivants
        const skip = parseInt(url.searchParams.get('skip') || '0');
        console.log(`🔵 Batch depth: ${depth}/${MAX_RECURSION_DEPTH}, limit: ${limit}, photon: ${photonAvailable ? 'on' : 'off'}, skip: ${skip}`);
        // Initialize Supabase client
        const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
        // Get brevets without coordinates, with at least ville_depart, and not yet tried
        let query = supabase.from('brevets').select('id, ville_depart, departement, pays, region').is('latitude', null).is('last_geocoding_try', null).not('ville_depart', 'is', null).neq('ville_depart', 'Pas encore déterminée').order('id').range(skip, skip + limit - 1);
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
                    // Brevet laissé tel quel (non marqué) ; on poursuit le lot avec les autres géocodeurs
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
        const { count: remainingCount } = await supabase
            .from('brevets')
            .select('id', { count: 'exact', head: true })
            .is('latitude', null)
            .is('last_geocoding_try', null)
            .not('ville_depart', 'is', null)
            .neq('ville_depart', 'Pas encore déterminée');
        const remaining = remainingCount || 0;
        // Les brevets en attente de Photon restent dans ce total : le lot suivant ne part que s'il en reste d'autres
        const nextSkip = skip + skippedCount;
        const hasMoreToProcess = remaining > nextSkip;
        let nextBatchTriggered = false;
        // Auto-invocation récursive si nécessaire
        if (hasMoreToProcess && depth < MAX_RECURSION_DEPTH) {
            const nextUrl = `${SUPABASE_URL}/functions/v1/geocode-all-brevets?limit=${limit}&depth=${depth + 1}${photonAvailable ? '' : '&photon=off'}${nextSkip > 0 ? `&skip=${nextSkip}` : ''}`;
            console.log(`🔵 Triggering next batch (depth ${depth + 1}), ${remaining} brevets remaining...`);
            fetch(nextUrl, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                    'Content-Type': 'application/json'
                }
            }).catch(err => console.error('🔴 Failed to trigger next batch:', err));
            nextBatchTriggered = true;
        } else if (hasMoreToProcess) {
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
