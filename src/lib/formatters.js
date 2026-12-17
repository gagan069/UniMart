/**
 * Returns the singular form when count === 1, otherwise the plural form.
 */
export function plural(count, singular, pluralForm = `${singular}s`) {
  return Number(count) === 1 ? singular : pluralForm;
}

/**
 * Formats a numeric count with its grammatically correct singular or plural label.
 */
export function formatCount(count, singular, pluralForm = `${singular}s`) {
  const n = Number(count) || 0;
  return `${n} ${plural(n, singular, pluralForm)}`;
}
