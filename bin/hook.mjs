/** @type {import("node:module").LoadHook} */
export async function load(url, context, nextLoad) {
  const output = await nextLoad(url, context);

  console.log("loaded", {
    source: output.source?.toString(),
    format: output.format,
    url,
  });

  return output;
}
