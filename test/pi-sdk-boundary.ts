// Check the product's TS/JS source and build scripts, not tests or generated bundles.
// Run with node --import tsx test/pi-sdk-boundary.ts [checkout] for the full inventory.
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

export type Category =
  | 'instanceMethod' | 'hookWrite' | 'globalWrite' | 'httpGlobal' | 'dependencyWrite'
  | 'privateMember' | 'privateImport' | 'buildResolver' | 'buildEntry'
  | 'publicHook' | 'queueRead' | 'configuration' | 'workerEnvironment' | 'processState' | 'publicImport' | 'typeImport';

export interface Finding {
  file: string;
  line: number;
  category: Category;
  detail: string;
}

const piSource = (node: ts.Node) => /[/\\]node_modules[/\\]@earendil-works[/\\]pi-/.test(node.getSourceFile().fileName);
const isAccess = (node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

function unwrap(expr: ts.Expression): ts.Expression {
  while (ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr) ||
    ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isAwaitExpression(expr))
    expr = expr.expression;
  return expr;
}

export function inspect(root: string, fixture?: string): Finding[] {
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config;
  const { options, fileNames } = ts.parseJsonConfigFileContent(
    { ...config, include: ['src', 'scripts'] }, ts.sys, root, { allowJs: true },
  );
  const host = ts.createCompilerHost(options);
  const fixtureName = join(root, 'synthetic-boundary-case.ts');
  if (fixture !== undefined) {
    const read = host.readFile;
    host.readFile = name => name === fixtureName ? fixture : read(name);
  }
  const roots = fixture === undefined ? fileNames : [fixtureName];
  const program = ts.createProgram(roots, options, host);
  const checker = program.getTypeChecker();
  const found: Finding[] = [];
  const privateNames = new Set<string>();
  for (const declaration of program.getSourceFiles()) {
    if (!declaration.isDeclarationFile || !piSource(declaration)) continue;
    for (const stmt of declaration.statements) {
      if (!ts.isClassDeclaration(stmt)) continue;
      for (const field of stmt.members)
        if (field.name && ts.getCombinedModifierFlags(field) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))
          privateNames.add(field.name.getText());
    }
  }
  if (!privateNames.size) throw Error('Could not resolve Pi declarations');

  function declaration(node: ts.Node) {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    // Pick/Partial preserve the SDK declarations but may have no valueDeclaration.
    return symbol?.valueDeclaration ?? symbol?.declarations?.find(piSource);
  }

  // Keep provenance across a local alias or an assertion such as (session.agent as any).
  function origin(expr: ts.Expression, depth = 0): ts.Expression {
    expr = unwrap(expr);
    if (depth < 8 && ts.isIdentifier(expr)) {
      const decl = declaration(expr);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return origin(decl.initializer, depth + 1);
    }
    return expr;
  }

  function keys(key: ts.Expression): string[] {
    if (ts.isStringLiteralLike(key)) return [key.text];
    const type = checker.getTypeAtLocation(key);
    return (type.isUnion() ? type.types : [type]).map(t => t.isStringLiteral() ? t.value : '*');
  }

  // A write to the installed tree can be hidden behind join(), verifiedEntry() or a local binding.
  function installedPath(expr: ts.Expression, depth = 0): boolean {
    if (depth > 8) return false;
    const value = origin(expr);
    if (ts.isStringLiteralLike(value)) return /(?:^|[/\\])node_modules(?:[/\\]|$)/.test(value.text);
    if (ts.isTemplateExpression(value))
      return value.head.text.includes('node_modules') ||
        value.templateSpans.some(s => s.literal.text.includes('node_modules') || installedPath(s.expression, depth + 1));
    if (ts.isBinaryExpression(value)) return installedPath(value.left, depth + 1) || installedPath(value.right, depth + 1);
    if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
      if (['import.meta.resolve', 'require.resolve'].includes(value.expression.getText())) return true;
      return !!value.arguments?.some(arg => installedPath(arg, depth + 1));
    }
    return false;
  }

  for (const path of roots) {
    const source = program.getSourceFile(path);
    if (!source) throw Error('Could not inspect ' + path);
    const file = relative(root, path).replaceAll('\\', '/');
    function add(node: ts.Node, category: Category, detail: string) {
      const { line } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
      found.push({ file, line: line + 1, category, detail });
    }

    function imported(arg: ts.Expression, typeOnly = false) {
      const module = origin(arg);
      if (!ts.isStringLiteralLike(module)) {
        if (ts.isPropertyAccessExpression(module) && ts.isNewExpression(module.expression) &&
          module.expression.expression.getText() === 'URL') {
          const [part, base] = module.expression.arguments ?? [];
          const entry = base && origin(base);
          const specifier = entry && ts.isCallExpression(entry) && entry.expression.getText() === 'import.meta.resolve'
            && entry.arguments[0] && origin(entry.arguments[0]);
          if (part && ts.isStringLiteralLike(part) && entry?.getText() === 'import.meta.url' &&
            !part.text.includes('node_modules')) return;
          const prefix = specifier && ts.isStringLiteralLike(specifier) ? specifier.text : '<computed base>';
          add(arg, 'privateImport', prefix + ' -> ' + (part && ts.isStringLiteralLike(part) ? part.text : '<computed URL>'));
        } else {
          add(arg, 'privateImport', '<computed module>');
        }
        return;
      }
      if (!module.text.includes('@earendil-works/pi-')) return;
      try {
        if (!module.text.startsWith('@earendil-works/pi-')) throw Error();
        // Public exports include pi-ai wildcard subpaths. A wildcard must resolve to a file.
        if (!existsSync(new URL(import.meta.resolve(module.text)))) throw Error();
        add(arg, typeOnly ? 'typeImport' : 'publicImport', module.text);
      } catch {
        add(arg, 'privateImport', module.text);
      }
    }

    function member(target: ts.Expression, name: string, write: boolean) {
      const original = origin(target);
      if (write) {
        const owner = original.getText();
        if (owner === 'process' && name === 'exitCode') return;
        if (owner === 'process.env') {
          add(target, 'workerEnvironment', name);
          return;
        }
        if (['globalThis', 'global', 'process', 'require.cache', 'require.extensions'].includes(owner) ||
          name === 'prototype' || name === '__proto__' ||
          (isAccess(original) && (ts.isPropertyAccessExpression(original)
            ? original.name.text === 'prototype' : keys(original.argumentExpression).includes('prototype')))) {
          add(target, 'globalWrite', owner + '.' + name);
          return;
        }
      }
      for (const value of new Set([unwrap(target), original])) {
        const type = checker.getNonNullableType(checker.getTypeAtLocation(value));
        const field = type.getProperty(name);
        const fieldDecl = field?.declarations?.find(piSource);
        const declared = type.getSymbol()?.declarations?.find(piSource) ?? fieldDecl?.parent;
        if (!declared) continue;
        const flags = fieldDecl && ts.getCombinedModifierFlags(fieldDecl);
        const owner = ts.isClassDeclaration(declared) ? declared.name?.text : type.getSymbol()?.name;
        const detail = owner + '.' + name;
        if ((flags && flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) ||
          (!field && ts.isClassDeclaration(declared) && !type.getConstructSignatures().length))
          add(target, 'privateMember', detail);
        if (!write) return;
        if (ts.isSourceFile(declared) || type.getConstructSignatures().length) {
          add(target, 'globalWrite', detail);
        } else if (ts.isClassDeclaration(declared)) {
          add(target, fieldDecl && ts.isMethodDeclaration(fieldDecl) ? 'instanceMethod' : 'hookWrite', detail);
        }
        return;
      }
    }

    function call(node: ts.CallExpression) {
      const expr = node.expression;
      const [first, second] = node.arguments;
      const method = ts.isPropertyAccessExpression(expr) ? expr.name.text : expr.getText();
      if (expr.kind === ts.SyntaxKind.ImportKeyword || (method === 'require' && ts.isIdentifier(expr) &&
        first && (ts.isStringLiteralLike(origin(first)) || installedPath(first)))) {
        if (first) imported(first);
        return;
      }
      if (first && second && method === 'get' && ts.isPropertyAccessExpression(expr) && expr.expression.getText() === 'Reflect')
        for (const name of keys(second)) member(first, name, false);
      if (first && /^(assign|defineProperty|defineProperties|set|deleteProperty|setPrototypeOf)$/.test(method) &&
        ts.isPropertyAccessExpression(expr) && ['Object', 'Reflect'].includes(expr.expression.getText())) {
        if (method === 'assign' || method === 'defineProperties') {
          for (const arg of node.arguments.slice(1)) {
            const props = checker.getTypeAtLocation(arg).getProperties();
            for (const name of props.length ? props.map(p => p.name) : ['*']) member(first, name, true);
          }
        } else {
          for (const name of second && method !== 'setPrototypeOf' ? keys(second) : ['__proto__']) member(first, name, true);
        }
      }
      if (method === 'onResolve' || method === 'onLoad') {
        const filter = first && ts.isObjectLiteralExpression(first)
          ? first.properties.find(p => p.name?.getText() === 'filter') : undefined;
        const selector = filter && ts.isPropertyAssignment(filter) ? filter.initializer.getText() : '*';
        const targets: string[] = [];
        function target(child: ts.Node) {
          if (ts.isPropertyAssignment(child) && child.name.getText() === 'path') {
            const path = origin(child.initializer);
            if (ts.isStringLiteralLike(path)) targets.push(path.text);
            else if (ts.isCallExpression(path) && ts.isPropertyAccessExpression(path.expression)
              && path.expression.name.text === 'get') targets.push('<entry map>');
            else if (ts.isCallExpression(path) && path.arguments[0] && ts.isStringLiteralLike(path.arguments[0]))
              targets.push('<package ' + path.arguments[0].text + '>');
            else targets.push('<computed target>');
          }
          ts.forEachChild(child, target);
        }
        if (second) target(second);
        add(node, 'buildResolver', method + ' ' + selector + ' -> ' + targets.join(', '));
      }
      const decl = ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr) ? declaration(expr) : undefined;
      const name = decl && ts.isFunctionDeclaration(decl) ? decl.name?.text ?? method : method;
      const openForWrite = /^open(?:Sync)?$/.test(name) && second &&
        !(ts.isStringLiteralLike(second) && ['r', 'rs', 'sr'].includes(second.text));
      if (openForWrite ||
        /^(?:writeFile|appendFile|createWriteStream|chmod|chown|truncate|rm|rmdir|unlink|rename|mkdir|copyFile|cp|symlink|link)(?:Sync)?$/.test(name)) {
        const targets = /^(?:cp|copyFile|link|symlink)/.test(name) ? [second] : name.startsWith('rename') ? [first, second] : [first];
        if (targets.some(t => t && installedPath(t))) add(node, 'dependencyWrite', name);
      }
      if (decl && /[/\\]node_modules[/\\]undici(?:-types)?[/\\]/.test(decl.getSourceFile().fileName) &&
        ['globalThisInstall', 'install', 'setGlobalDispatcher', 'setGlobalOrigin'].includes(name))
        add(node, 'httpGlobal', 'undici.' + (name === 'globalThisInstall' ? 'install' : name));
      if (ts.isPropertyAccessExpression(expr) && expr.expression.getText() === 'process' &&
        ['umask', 'chdir'].includes(method) && first) add(node, 'processState', method);
      if (!decl || !piSource(decl)) return;
      if (ts.isFunctionDeclaration(decl) && /^(?:register|unregister|reset|set[A-Z]|configure[A-Z]|clear[A-Z])/.test(name))
        add(node, 'globalWrite', name);
      else if (name === 'peekQueuedMessages') add(node, 'queueRead', name);
      else if (name === 'on' || name === 'subscribe' || name === 'registerTool')
        add(node, 'publicHook', name === 'on' && first ? 'on.' + keys(first).join('|') : name);
      else if (/^(?:registerProvider|createAgentSession|bindExtensions|inMemory|create)$/.test(name) || /^set[A-Z]/.test(name))
        add(node, 'configuration', name);
    }

    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node)) imported(node.moduleSpecifier, node.importClause?.isTypeOnly);
      if (ts.isExportDeclaration(node) && node.moduleSpecifier) imported(node.moduleSpecifier, node.isTypeOnly);
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) imported(node.argument.literal, true);
      if (ts.isCallExpression(node)) call(node);
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ts.isObjectLiteralExpression(node.parent)) {
        const name = node.name.getText();
        if (['preflightResult', 'streamSimple', 'resourceLoader', 'customTools', 'settingsManager'].includes(name) &&
          checker.getContextualType(node.parent)?.getNonNullableType().getProperty(name)?.declarations?.some(piSource))
          add(node, 'configuration', name);
      }
      if (ts.isStringLiteralLike(node) && node.text.includes('node_modules/@earendil-works/pi-') &&
          node.text.includes('/dist/')) add(node, 'buildEntry', node.text);
      if (ts.isPropertyAssignment(node) && file.startsWith('scripts/') && node.name.getText() === 'alias')
        add(node, 'buildResolver', 'alias');
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
        for (const field of node.name.elements) {
          const key = field.propertyName ?? field.name;
          if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && privateNames.has(key.text))
            member(node.initializer, key.text, false);
        }
      }
      if (isAccess(node)) {
        let target: ts.Expression = node;
        while (ts.isParenthesizedExpression(target.parent) || ts.isAsExpression(target.parent) ||
          ts.isTypeAssertionExpression(target.parent) || ts.isNonNullExpression(target.parent)) target = target.parent;
        const parent = target.parent;
        const write = (ts.isBinaryExpression(parent) && parent.left === target &&
          parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
          ts.isDeleteExpression(parent) || ts.isPostfixUnaryExpression(parent) ||
          (ts.isPrefixUnaryExpression(parent) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator));
        if (write || ts.isElementAccessExpression(node) || privateNames.has(node.name.text)) {
          const names = ts.isPropertyAccessExpression(node) ? [node.name.text] : keys(node.argumentExpression);
          for (const name of names) member(node.expression, name, write);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return found;
}

if (process.argv[1] === import.meta.filename)
  console.log(JSON.stringify(inspect(resolve(process.argv[2] ?? join(import.meta.dirname, '..'))), null, 2));
