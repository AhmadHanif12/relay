import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

// shadcn/ui Button, restyled to the Relay palette.
const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-clay focus-visible:outline-offset-2 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-rust text-white font-semibold hover:bg-rust-dark',
        outline: 'border border-line bg-white text-ink hover:bg-sand',
        ghost: 'bg-transparent text-ink hover:bg-sand',
        dark: 'bg-ink text-ivory hover:bg-ink/90',
      },
      size: {
        default: 'h-11 px-4 rounded-xl text-sm',
        lg: 'h-13 px-5 rounded-2xl text-[15px]',
        icon: 'size-11 rounded-xl',
        round: 'size-10 rounded-full',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export function Button({ className, variant, size, asChild = false, ...props }:
  React.ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'button';
  return <Comp className={cn(buttonVariants({ variant, size, className }))} {...props} />;
}
