export function shippingCost(weightKg, express) {
  return express ? (weightKg > 10 ? 25 : 15) : weightKg > 10 ? 12 : 5;
}
