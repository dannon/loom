import type { Brand } from "@galaxyproject/orbit-browser";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * Olit, to the user and the model, and the prefix of everything it has kept since before the
 * split: its browser database and tab lock, record slugs, skills repo and saved credentials.
 * Before Orbit's brain its records were `olit-<session>` pages (0.0.11) and `notebook-<session>`
 * pages (0.0.13).
 */
export const OLIT_BRAND: Brand = {
  id: "olit",
  name: "Olit",
  previousDatabase: true,
  previousRecords: [new RegExp(`^olit-${UUID}$`, "i"), new RegExp(`^notebook-${UUID}$`, "i")],
};
