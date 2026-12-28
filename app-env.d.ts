// What the app's JavaScript may assume, for `npm run typecheck` (tsconfig.checkjs.json): the imports the kernel serves as text,
// and the shapes the kernel hands fetch(). AGENTS.md, "Rules for app/", is the words; these are the types. A file opts in with
// // @ts-check among its first lines; the checker then holds it to strict, the way kernel/*.ts already is.
// This file is a script, not a module: that is what makes everything here global.

// Any file in the app that isn't .js is imported as text (AGENTS.md: "Any other file is imported as text").
declare module "*.html" {
  const text: string;
  export default text;
}
declare module "*.css" {
  const text: string;
  export default text;
}
declare module "*.txt" {
  const text: string;
  export default text;
}
declare module "*.svg" {
  const text: string;
  export default text;
}
declare module "*.webmanifest" {
  const text: string;
  export default text;
}

/** The only storage an app has: get, put, delete and list, all async. `list` gives [key, value] pairs in key order. */
type Store = {
  get(key: string): Promise<any>;
  put(key: string, value: any): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<[string, any][]>;
};

/** Someone signed in: an id made for this site, and the name they typed. A page or request without one gets null. */
type User = { id: string; name: string };

/** tell(topic, data?) sends to every open page of this copy of the app that listens to the topic. */
type Tell = (topic: string, data?: unknown) => void;
