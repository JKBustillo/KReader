const plainCollator = new Intl.Collator();
const numericCollator = new Intl.Collator(undefined, { numeric: true });

/** Locale order. One shared collator is ~10x faster over a big list than `localeCompare` per pair. */
export const compareText = plainCollator.compare;

/** Locale order with numbers by value ("2" before "10"). */
export const compareNatural = numericCollator.compare;
