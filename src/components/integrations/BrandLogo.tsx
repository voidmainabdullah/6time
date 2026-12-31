import { useState } from 'react'
import { cn } from '#/utils/id'
import { Icon } from '#/components/ui/Icon'
import { brandAssets } from './brandAssets'

/** A provider mark is sourced from the public toolkit catalog or an identified brand asset.
 * Static SVG images are isolated as img elements (never raw HTML) and loaded locally. */
export function brandLogoPath(brand?: string): string | undefined {
  if (!brand) return undefined
  const key = brand.toLowerCase().trim()
  return Object.prototype.hasOwnProperty.call(brandAssets, key) ? brandAssets[key] : undefined
}
export const hasBrandLogo = (brand?: string) => !!brandLogoPath(brand)

function LogoImage({src, size, fallbackIcon}:{src:string;size:number;fallbackIcon:string}) {
  const [failed,setFailed]=useState(false)
  return failed
    ? <Icon name={fallbackIcon} size={Math.round(size*.45)} className="text-muted" />
    : <img src={src} alt="" decoding="async" loading="lazy" width={size} height={size} onError={()=>setFailed(true)} className="block max-h-full max-w-full object-contain" style={{width:Math.round(size*.68),height:Math.round(size*.68)}} />
}

export function BrandLogo({ brand, fallbackIcon = 'Plug', size = 40, className }: { brand?: string; fallbackIcon?: string; size?: number; className?: string }) {
  const src=brandLogoPath(brand)
  return <span data-brand={src?brand:undefined} className={cn('inline-flex shrink-0 items-center justify-center rounded-lg border border-[#e4e4e7] bg-white',!src&&'!border-line !bg-subtle',className)} style={{width:size,height:size}} aria-hidden="true">
    {src?<LogoImage key={src} src={src} size={size} fallbackIcon={fallbackIcon}/>:<Icon name={fallbackIcon} size={Math.round(size*.45)} className="text-muted"/>}
  </span>
}
