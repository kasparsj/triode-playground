export function readDraftUrl(url) {
  const { searchParams } = url;
  return {
    preset: searchParams.get("example"),
    newSketch: searchParams.get("new") === "1",
    source: searchParams.get("code"),
    params: searchParams.get("params"),
  };
}

export function writeDraftUrl(base, { preset, newSketch, code, params }) {
  const url = new URL(base);
  if (newSketch) {
    url.searchParams.set("new", "1");
    url.searchParams.delete("example");
  } else {
    url.searchParams.delete("new");
    if (preset != null) url.searchParams.set("example", preset);
    else url.searchParams.delete("example");
  }
  for (const [key, value] of [["code", code], ["params", params]]) {
    if (value == null) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  return url;
}
