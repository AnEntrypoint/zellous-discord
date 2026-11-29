import tseslint from "typescript-eslint";

const rules = {
  "no-empty": ["error", { allowEmptyCatch: false }],
  "@typescript-eslint/no-explicit-any": "error"
};

export default [
  { ignores: ["dist/**", "node_modules/**", "data/**"] },
  { files: ["src/**/*.ts", "test/**/*.ts"], languageOptions: { parser: tseslint.parser }, plugins: { "@typescript-eslint": tseslint.plugin }, rules },
  { files: ["scripts/**/*.mjs"], plugins: { "@typescript-eslint": tseslint.plugin }, rules: { "no-empty": rules["no-empty"] } }
];
