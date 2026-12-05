import fs from 'node:fs';
import path from 'node:path';

export interface StackDetectionResult {
  manifests: string[];
  languages: string[];
  suggestedTestCommands: string[];
  suggestedLintCommands: string[];
}

export function detectStack(repoDir: string): StackDetectionResult {
  const manifests: string[] = [];
  const languages = new Set<string>();
  const suggestedTestCommands = new Set<string>();
  const suggestedLintCommands = new Set<string>();

  const pkgJsonPath = path.join(repoDir, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    manifests.push('package.json');
    languages.add(
      fs.existsSync(path.join(repoDir, 'tsconfig.json')) ? 'TypeScript/Node.js' : 'JavaScript/Node.js'
    );
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      if (scripts.test) suggestedTestCommands.add('npm test');
      if (scripts.lint) suggestedLintCommands.add('npm run lint');
      if (scripts.typecheck) suggestedLintCommands.add('npm run typecheck');
    } catch {
      suggestedTestCommands.add('npm test');
    }
  }

  if (fs.existsSync(path.join(repoDir, 'go.mod'))) {
    manifests.push('go.mod');
    languages.add('Go');
    suggestedTestCommands.add('go test ./...');
    suggestedLintCommands.add('go vet ./...');
  }

  if (fs.existsSync(path.join(repoDir, 'Gemfile'))) {
    manifests.push('Gemfile');
    languages.add('Ruby');
    suggestedTestCommands.add('bundle exec rspec');
    suggestedLintCommands.add('bundle exec rubocop');
  }

  if (fs.existsSync(path.join(repoDir, 'pyproject.toml'))) {
    manifests.push('pyproject.toml');
    languages.add('Python');
    suggestedTestCommands.add('pytest');
    suggestedLintCommands.add('ruff check .');
  }

  if (fs.existsSync(path.join(repoDir, 'Cargo.toml'))) {
    manifests.push('Cargo.toml');
    languages.add('Rust');
    suggestedTestCommands.add('cargo test');
    suggestedLintCommands.add('cargo clippy');
  }

  return {
    manifests,
    languages: Array.from(languages),
    suggestedTestCommands: Array.from(suggestedTestCommands),
    suggestedLintCommands: Array.from(suggestedLintCommands),
  };
}
