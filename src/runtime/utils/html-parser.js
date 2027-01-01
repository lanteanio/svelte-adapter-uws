// Source modules resolve dependencies directly from the adapter package.
export { parse } from 'parse5';

/** A built server loads the parser here, and only if it has a waiting room. */
export async function loadHtmlParser() {}
