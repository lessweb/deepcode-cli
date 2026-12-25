import corePackage from "../../package.json" with { type: "json" };

/** The public application identity sent with every request owned by Deep Code. */
export const APP_IDENTITY = Object.freeze({
  product: "deepcode-cli",
  version: corePackage.version,
  url: "https://github.com/lessweb/deepcode-cli",
});

export function userAgent(): string {
  return `${APP_IDENTITY.product}/${APP_IDENTITY.version} (+${APP_IDENTITY.url})`;
}

export function attributionHeaders(): Record<string, string> {
  return { "user-agent": userAgent() };
}

/** Merge caller headers while making the application identity mandatory. */
export function withAttributionHeaders(headers?: RequestInit["headers"]): Record<string, string> {
  const result = new Headers(headers);
  result.set("user-agent", userAgent());
  return Object.fromEntries(result.entries());
}
