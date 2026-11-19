/** Shared text input primitive matching the host theme tokens and focus rings. */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { forwardRef, type InputHTMLAttributes } from "react";

import { cn } from "../../lib/utils.ts";

const INPUT_BASE_CLASS =
  "h-8 rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input ref={ref} className={cn(INPUT_BASE_CLASS, className)} {...props} />
  ),
);
Input.displayName = "Input";

export { Input };
