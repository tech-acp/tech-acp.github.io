import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isAuthorized } from '../_shared/auth.ts';
import { geocodeAddress, PhotonUnavailableError } from './geocode.ts';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
// Configuration pour l'auto-invocation récursive
const MAX_RECURSION_DEPTH = 100; // Max 100 itérations = 3000 brevets max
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
