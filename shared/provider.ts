export type ProviderName = "mimo" | "doubao" | "deepseek" | "demo";
export type RequestedProvider = "auto" | Exclude<ProviderName, "demo">;

export type ProviderAvailability = {
  mimo: boolean;
  doubao: boolean;
  deepseek: boolean;
};

export function chooseProvider(
  requested: RequestedProvider,
  available: ProviderAvailability,
): ProviderName {
  // Stored historical labels remain valid, but never select old APIs.
  return available.deepseek ? "deepseek" : "demo";
}
