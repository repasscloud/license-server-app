/** Imported edition names are lower case ("small business"). People see them capitalised; a name typed with capitals is left alone. */
export const editionLabel = (name: string): string => (name === name.toLowerCase() ? name.replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase()) : name);
