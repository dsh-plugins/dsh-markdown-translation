const external = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@dsh-plugin/dsh-loader/client'];
export default {
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  clean: false,
  sourcemap: true,
  deps: {
    neverBundle: external,
    alwaysBundle: id => external.includes(id) ? undefined : true,
    onlyBundle: [/^(?:mdast-|micromark|unist-|character-entities|decode-named-character-reference|ccount|devlop|escape-string-regexp)/]
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  outputOptions: {
    entryFileNames: 'client.js',
    codeSplitting: false,
    banner: 'window.__ModuleLoader__.load({ id: "@dsh-plugin/dsh-markdown-translation", factory: (require) => {',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });'
  }
};
