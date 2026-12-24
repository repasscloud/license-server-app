// Dates as people read them. Machine formats (wire contract, API) never use this.

const DAY = new Intl.DateTimeFormat('en-AU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** "7 January 2027" (UTC). */
export const longDate = (d: Date | string): string => DAY.format(new Date(d));
