import { register } from "node:module";

console.log("Loader.mjs");

register("./hook.mjs", import.meta.url);
