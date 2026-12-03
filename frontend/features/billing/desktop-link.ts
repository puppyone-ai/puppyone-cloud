export type DesktopScheme = "puppyone" | "puppyone-internal" | "puppyone-development";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

export function desktopSchemeForHost(hostname: string): DesktopScheme {
  const host = hostname.toLowerCase();
  if (LOCAL_HOSTS.has(host) || host.endsWith(".localhost")) return "puppyone-development";
  if (/(^|[.-])(qubits|staging)([.-]|$)/.test(host)) return "puppyone-internal";
  return "puppyone";
}
