import Image from "next/image";
import { cn } from "@/lib/utils";

/** The BloomPDF app icon (public/logo.png). */
export function LogoMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <Image
      src="/logo.png"
      alt=""
      aria-hidden
      width={size}
      height={size}
      className={cn("object-contain select-none", className)}
      style={{ width: size, height: size }}
    />
  );
}

/** Logo and name. The name is real text, so it stays readable on dark backgrounds. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 select-none", className)}>
      <Image src="/logo.png" alt="BloomPDF" width={34} height={34} priority className="object-contain" />
      <span aria-hidden className="text-[17px] font-semibold tracking-tight text-foreground">
        Bloom <span className="text-primary">PDF</span>
      </span>
    </span>
  );
}
