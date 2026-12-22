// Photon (données OpenStreetMap) : Nominatim renvoie 403 aux IP de Supabase
const PHOTON_CONFIG = {
    baseUrl: 'https://photon.komoot.io',
    userAgent: 'BRM-Cycling-Map-Explorer/1.0',
    rateLimit: 1000,
    maxRetries: 3
};
// Géoplateforme (IGN) : géocodeur officiel français, sans clé, utilisé en premier pour les départs en France
const GEOPF_URL = 'https://data.geopf.fr/geocodage/search';
// Open-Meteo (données GeoNames) : gratuit, sans clé, ne connaît que les noms de villes.
// Utilisé avant Photon pour les départs hors de France
const OPEN_METEO_URL = 'https://geocoding-api.open-meteo.com/v1/search';
// Photon indisponible (429, 403 aux IP de Supabase, 5xx, réseau) : erreur temporaire, les brevets
// concernés ne sont pas marqués comme échoués, la prochaine synchro les reprendra
export class PhotonUnavailableError extends Error {}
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
                // Intl.Locale ramène les codes obsolètes au code actuel (YU et CS → RS) : sans cela
                // "Serbia" donnait "yu", inconnu d'Open-Meteo
                if (name) map.set(normalizeCountry(name), new Intl.Locale(`und-${a}${b}`).region!.toLowerCase());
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

export async function geocodeAddress(city, department, country, region, photonAvailable) {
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

    // Si departement est en fait le nom du pays (ex: "Brest", departement="Belarus"), utiliser region à la place.
    // Le pays reste toujours dans la requête : sans lui, "Brest" seul tombait en Bretagne
    if (department && country && areSameCountry(department, country)) {
        if (region) addressParts.push(region);
    } else if (department) {
        addressParts.push(department);
    }
    if (country) addressParts.push(country);
    const expectedCountryCode = country ? COUNTRY_NAME_TO_ISO.get(normalizeCountry(country)) : null;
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
            const response = await fetch(`${PHOTON_CONFIG.baseUrl}/api/?q=${encodedQuery}&limit=5`, {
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
            // Préférer un résultat dans le pays du brevet (homonymes) ; à défaut garder le premier, car certains
            // départs sont réellement de l'autre côté de la frontière (Belfast pour un club irlandais, Konstanz
            // pour un club suisse)
            const match = features.find((feature) => (feature.properties?.countrycode || '').toLowerCase() === expectedCountryCode) || features[0];
            // GeoJSON : [longitude, latitude]
            const [lon, lat] = match.geometry.coordinates;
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
