// Vérification manuelle (appelle les vrais géocodeurs) : node supabase/functions/geocode-all-brevets/geocode.check.ts
import assert from 'node:assert/strict';
import { geocodeAddress } from './geocode.ts';

// [ville, département, pays, région, latitude, longitude attendues à 1° près]
const cases: [string, string | null, string, string | null, number, number][] = [
    ['Brest', 'Belarus', 'Belarus', null, 52.1, 23.7],
    ['Gomel', 'Belarus', 'Belarus', null, 52.4, 31.0],
    ['Lida', 'Belarus', 'Belarus', null, 53.9, 25.3],
    ['Sombor', 'Serbia', 'Serbia', null, 45.8, 19.1],
    ['Cahors', 'Lot', 'France', 'Occitanie', 44.45, 1.44],
    // Départ de l'autre côté de la frontière : doit rester placé
    ['Belfast', 'Antrim', 'Ireland', 'Ulster', 54.6, -5.93],
    ['Konstanz (D)', 'Switzerland', 'Switzerland', 'Baden Württemberg', 47.66, 9.18],
];
for (const [city, department, country, region, lat, lon] of cases) {
    const coords = await geocodeAddress(city, department, country, region, true);
    assert.ok(coords, `${city} (${country}) introuvable`);
    assert.ok(Math.abs(coords.latitude - lat) < 1 && Math.abs(coords.longitude - lon) < 1,
        `${city} (${country}) placé en ${coords.latitude}, ${coords.longitude}`);
    console.log(`ok ${city}, ${country}`);
}
