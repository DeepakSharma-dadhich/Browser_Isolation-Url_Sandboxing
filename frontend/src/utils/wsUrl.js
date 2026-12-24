/**
 * Build an authenticated WebSocket URL for local dev (Vite proxy),
 * Docker/Oracle Nginx reverse proxy (same-origin /ws/), and Vercel -> Render.
 */
export function buildAuthenticatedWsUrl(wsPath) {
  const wsHost =
    import.meta.env.VITE_BACKEND_WS_URL ||
    (window.location.hostname.endsWith(".vercel.app")
      ? "browseguard-backend.onrender.com"
      : window.location.host);

  const protocol =
    window.location.protocol === "https:" || wsHost.includes("onrender.com") ? "wss:" : "ws:";

  const jwtToken = localStorage.getItem("bg_jwt_token");
  const params = new URLSearchParams(window.location.search);
  const extToken =
    params.get("ext_token") ||
    params.get("token") ||
    localStorage.getItem("bg_ext_token") ||
    "";

  const separator = wsPath.includes("?") ? "&" : "?";
  let authQuery = "";
  if (jwtToken) {
    authQuery = `${separator}token=${encodeURIComponent(jwtToken)}`;
  } else if (extToken) {
    authQuery = `${separator}ext_token=${encodeURIComponent(extToken)}`;
  }

  return `${protocol}//${wsHost}${wsPath}${authQuery}`;
}
