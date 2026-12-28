// Prettier over the files that are code. Everything is the default: double quotes, semicolons, two spaces, trailing commas.
// The one setting is printWidth, and it is high on purpose: this repository is written in dense one-line style, and the
// formatter has to keep that instead of fighting it. Markdown, SVG and the files the scripts make are left alone (.prettierignore).
/** @type {import("prettier").Config} */
export default {
  printWidth: 160,
};
