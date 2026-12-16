export function isEligibleForDiscount(customer) {
  if (customer.orders >= 5 && !customer.blocked) {
    return true;
  } else {
    return false;
  }
}

export function discountRate(customer) {
  return isEligibleForDiscount(customer) ? 0.1 : 0;
}
