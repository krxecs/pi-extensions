export function hasPiArgumentErrors(diagnostics: readonly { type: string }[]): boolean {
  return diagnostics.some(({ type }) => type === "error");
}

export function hasExplicitExtensionArgument(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--extension" ||
      arg.startsWith("--extension=") ||
      arg === "-e" ||
      arg.startsWith("-e=") ||
      (arg.startsWith("-e") && arg.length > 2),
  );
}
