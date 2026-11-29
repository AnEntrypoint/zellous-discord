import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/**", "node_modules/**", "data/**", "scripts/**", "test/**"] },
  {
    files: ["src/**/*.ts"],
    languageOptions: { parser: tseslint.parser },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "no-empty": ["error", { allowEmptyCatch: false }],
      "@typescript-eslint/no-explicit-any": "error"
    }
  }
];
