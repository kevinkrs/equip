# Run in a task image with the test patch applied: python3 gold-only.py <base commit> <test file>...
# Prints, for every `from <module> import <name>` of the repo's own code in the test files, where it sits (the dotted
# test id prefix it covers) and whether the base commit already defines that name.
import ast
import json
import os
import subprocess
import sys

base, paths = sys.argv[1], sys.argv[2:]


def show(path):
    r = subprocess.run(
        ["git", "show", f"{base}:{path}"], capture_output=True, text=True
    )
    return r.stdout if r.returncode == 0 else None


def names_of(module):
    """The names a base module defines at top level, star imports followed; None if it has no file."""
    p = module.replace(".", "/")
    for f, package in ((f"{p}.py", module.rpartition(".")[0]), (f"{p}/__init__.py", module)):
        src = show(f)
        if src is not None:
            return top_names(src, package)
    return None


def top_names(src, package):
    names = set()

    def scan(body):
        for n in body:
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                names.add(n.name)
            elif isinstance(n, ast.Assign):
                for t in n.targets:
                    names.update(x.id for x in ast.walk(t) if isinstance(x, ast.Name))
            elif isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name):
                names.add(n.target.id)
            elif isinstance(n, ast.ImportFrom) and any(a.name == "*" for a in n.names):
                parts = package.split(".")
                origin = ".".join(parts[: len(parts) - n.level + 1] if n.level else [])
                target = ".".join(x for x in (origin, n.module) if x)
                names.update(names_of(target) or set())
            elif isinstance(n, (ast.Import, ast.ImportFrom)):
                names.update((a.asname or a.name).split(".")[0] for a in n.names)
            elif isinstance(n, (ast.If, ast.Try)):
                scan(n.body)
                scan(n.orelse)
                scan(getattr(n, "finalbody", []))
                for h in getattr(n, "handlers", []):
                    scan(h.body)

    scan(ast.parse(src).body)
    return names


def first_party(module):
    top = module.split(".")[0]
    return show(f"{top}/__init__.py") is not None or show(f"{top}.py") is not None


def in_base(module, name):
    p = module.replace(".", "/")
    # A submodule imported by name.
    if show(f"{p}/{name}.py") is not None or show(f"{p}/{name}/__init__.py") is not None:
        return True
    return name in (names_of(module) or set())


out = []


def visit(node, scope):
    for c in ast.iter_child_nodes(node):
        if (
            isinstance(c, ast.ImportFrom)
            and c.level == 0
            and c.module
            and first_party(c.module)
        ):
            for a in c.names:
                # A star import names nothing to check.
                if a.name == "*":
                    continue
                out.append(
                    {
                        "scope": scope,
                        "module": c.module,
                        "name": a.name,
                        "in_base": in_base(c.module, a.name),
                    }
                )
        named = isinstance(c, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
        visit(c, f"{scope}.{c.name}" if named else scope)


for path in paths:
    if not os.path.exists(path):
        continue
    with open(path) as f:
        visit(ast.parse(f.read()), path[:-3].replace("/", "."))
print(json.dumps(out))
