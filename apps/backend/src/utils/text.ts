/**
 * Cutting text without breaking a character.
 *
 * An emoji is two code units in a JavaScript string. `slice()` can land
 * between them and leave half of one, which is not valid text: Claude refused
 * a whole SEO request over it ("unpaired surrogate").
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** The text without any half characters. */
export const wellFormed = (text: string): string => text.replace(LONE_SURROGATE, '');

/** At most `max` long, never ending in half an emoji. */
export const cut = (text: string, max: number): string =>
  text.length <= max ? text : wellFormed(text.slice(0, max)).replace(/[\u200D\uFE0F]+$/, '');
