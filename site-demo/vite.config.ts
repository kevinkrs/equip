import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The hero demo on the static site: the app's canvas from a fixture, no server. Relative base for GitHub Pages.
export default defineConfig({
	root: "site-demo",
	base: "./",
	resolve: { tsconfigPaths: true },
	plugins: [
		// The site loads no external fonts: drop the app's Google Fonts import; index.html self-hosts Manrope.
		{
			name: "no-remote-fonts",
			enforce: "pre",
			transform(code, id) {
				if (!id.endsWith("src/styles.css")) return;
				const out = code.replace(
					/^@import url\('https:\/\/fonts\.googleapis\.com[^\n]*\n/m,
					"",
				);
				if (out === code)
					throw new Error(
						"site-demo: the Google Fonts import in src/styles.css changed; update this strip",
					);
				// The demo's root is site-demo/, so Tailwind must also scan the app's components in src/.
				return `${out}\n@source "./";\n`;
			},
		},
		tailwindcss(),
		viteReact(),
	],
	build: { outDir: "../site/demo", emptyOutDir: true },
});
