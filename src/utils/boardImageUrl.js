// Board uploads live on the API server, including when the dashboard uses a separate host.
export function boardImageUrl(url, apiBase = import.meta.env.VITE_API_URL || 'http://localhost:5000') {
  if (!url?.startsWith('/uploads/branding/')) return url;
  return new URL(url, new URL(apiBase, window.location.origin)).href;
}
