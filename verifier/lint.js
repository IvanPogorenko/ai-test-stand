import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { ESLint } from 'eslint';
import htmlhint from 'htmlhint';
import stylelint from 'stylelint';
import { walk } from '../shared/files.js';

const htmlRules = {
  'tagname-lowercase': true, 'attr-lowercase': true, 'attr-value-double-quotes': true,
  'doctype-first': true, 'tag-pair': true, 'id-unique': true, 'src-not-empty': true,
  'attr-no-duplication': true, 'title-require': true, 'alt-require': true,
};
const { HTMLHint } = htmlhint;
const eslint = new ESLint({
  overrideConfigFile: true,
  overrideConfig: [{
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { noInlineConfig: true },
    rules: { 'no-unreachable': 'error', 'no-dupe-keys': 'error', 'no-constant-binary-expression': 'error',
      'no-unused-vars': 'warn', 'no-var': 'warn', 'prefer-const': 'warn', eqeqeq: 'warn' },
  }],
});
const styleConfig = { extends: ['stylelint-config-standard'] };
const tools = {
  html: { name: 'HTMLHint', extensions: ['.html'], check: async (code) => HTMLHint.verify(code, htmlRules).map((message) => ({
    rule: message.rule.id, severity: message.type, line: message.line, column: message.col, message: message.message,
  })) },
  css: { name: 'Stylelint', extensions: ['.css'], check: async (code, file) => {
    const data = await stylelint.lint({ code, codeFilename: file, config: styleConfig, ignoreDisables: true });
    return data.results.flatMap(({ warnings }) => warnings.map(({ rule, severity, line, column, text }) =>
      ({ rule, severity, line, column, message: text })));
  } },
  js: { name: 'ESLint', extensions: ['.js', '.mjs'], check: async (code, file) => {
    const entries = await eslint.lintText(code, { filePath: file });
    return entries.flatMap(({ messages }) => messages.map(({ ruleId, severity, line, column, message }) =>
      ({ rule: ruleId, severity: severity === 2 ? 'error' : 'warning', line, column, message })));
  } },
};

export async function lint(directory) {
  const sources = await walk(directory);
  const results = {};
  for (const [type, tool] of Object.entries(tools)) {
    const files = sources.filter((file) => tool.extensions.includes(extname(file)));
    const unprocessed = [];
    const findings = [];
    let lines = 0;
    for (const file of files) {
      try {
        const code = await readFile(join(directory, file), 'utf8');
        // Use the same virtual paths when rechecking an artifact.
        const diagnostics = await tool.check(code, join(process.cwd(), 'source', file));
        lines += code ? code.replace(/\r?\n$/, '').split(/\r\n|\n|\r/).length : 0;
        findings.push(...diagnostics.map((diagnostic) => ({ file, ...diagnostic })));
      } catch (error) {
        unprocessed.push({ file, reason: error.message });
      }
    }
    const status = !files.length ? 'not_applicable' : unprocessed.length === files.length ? 'unavailable'
      : unprocessed.length ? 'partial' : 'measured';
    const count = ['partial', 'measured'].includes(status) ? findings.length : null;
    results[type] = { tool: tool.name, status, files, unprocessed, lines, count, perKloc: count !== null && lines ? count * 1000 / lines : null, findings };
  }
  return {
    status: Object.values(results).some((item) => item.status === 'unavailable' || item.status === 'partial')
      ? 'partial' : 'measured',
    tools: results,
    unsupported: sources.filter((file) => !Object.values(tools).some((tool) => tool.extensions.includes(extname(file)))),
  };
}
