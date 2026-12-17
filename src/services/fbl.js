const FBL_API_BASE = 'https://fbl.gg/api/v1';

export async function fblRequest(endpoint, options = {}) {
    const token = process.env.FBL_API_TOKEN;

    if (!token) {
        throw new Error('FBL_API_TOKEN is missing from environment variables.');
    }

    const response = await fetch(`${FBL_API_BASE}${endpoint}`, {
        ...options,
        headers: {
            Authorization: token,
            'Content-Type': 'application/json',
            ...options.headers
        }
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
        throw new Error(
            `FBL API Error (${response.status}): ${
                data?.detail || data?.title || 'Unknown error'
            }`
        );
    }

    return data;
}