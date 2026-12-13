module.exports = {
  plugins: {
    // Inlines relative CSS imports first, so `@import "…" layer(name)` lands in its
    // cascade layer the way Desktop's Vite build does (Next's css-loader reads
    // `layer()` as a media query). Package imports such as KaTeX stay with
    // css-loader, which resolves their relative font URLs.
    'postcss-import': { filter: path => path.startsWith('.') },
    tailwindcss: {},
    autoprefixer: {},
  },
};
