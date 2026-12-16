// Mirror of the server's PAPER_SIZES keys (src/job.js).
export const PAPER_SIZES = ['A3', 'A4', 'A5', 'B5', 'Letter', 'Legal'];
export const DEFAULT_PAPER = 'A4';

// Limits PageSize choices to sizes the preview can render, so preview matches print.
// Drops the PageSize option when none of its choices is known.
export function limitPageSizes(options) {
  const result = [];
  for (const option of options) {
    if (option.key !== 'PageSize') {
      result.push(option);
      continue;
    }
    const choices = option.choices.filter((choice) => PAPER_SIZES.includes(choice));
    if (choices.length === 0) {
      continue;
    }
    let defaultChoice = option.default;
    if (!choices.includes(defaultChoice)) {
      defaultChoice = choices.includes(DEFAULT_PAPER) ? DEFAULT_PAPER : choices[0];
    }
    result.push({ ...option, default: defaultChoice, choices });
  }
  return result;
}
