/**
 * The colour a picture shows along one of its edges.
 *
 * A caption that sits flush above or below a picture reads as part of it when it continues the
 * pixels it touches, rather than starting a band of its own. So the strip along that edge is
 * averaged into one colour, and the text colour is whichever of light and dark stays readable
 * on it. Everything here is best-effort: a picture that cannot be read back (a tainted canvas,
 * a file the renderer cannot decode) returns null and the caption keeps the sheet's own colour.
 */
export interface EdgeTone {
  /** The averaged edge colour, as a CSS colour. */
  background: string
  /** A text colour that keeps its contrast on `background`. */
  foreground: string
}

/** The strip's height in CSS pixels: about one caption band, so the sample is what the eye sees
 *  touching the caption rather than the whole picture's average. */
const BAND_PX = 24

/** How many columns the strip is averaged over. Enough to keep a single stray pixel from
 *  dominating, few enough for a 1×1 read. */
const COLUMNS = 8

/** sRGB value to linear light, which is what a contrast ratio is worked out in. */
function linear(channel: number): number {
  const c = channel / 255
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

/** The text colour with the better contrast against the given colour. */
function readableOn(red: number, green: number, blue: number): string {
  const luminance = 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
  // WCAG contrast against white and against the dark ink used on light colours.
  const onWhite = 1.05 / (luminance + 0.05)
  const onInk = (luminance + 0.05) / (linear(20) + 0.05)
  return onWhite >= onInk ? '#ffffff' : '#141414'
}

export function sampleEdgeTone(
  img: HTMLImageElement,
  edge: 'top' | 'bottom'
): EdgeTone | null {
  const width = img.naturalWidth
  const height = img.naturalHeight
  if (width === 0 || height === 0) return null
  // The strip of the picture the caption is flush with: one caption's height on screen, counted
  // in the picture's own pixels, so a thumbnail and a large photo are sampled the same way. A
  // picture that is not laid out yet falls back to a share of its height.
  const shown = img.offsetHeight
  const band = Math.max(
    1,
    Math.min(
      height,
      shown > 0
        ? Math.round((height / shown) * BAND_PX)
        : Math.round(height * 0.05)
    )
  )
  const canvas = document.createElement('canvas')
  canvas.width = COLUMNS
  canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  try {
    ctx.drawImage(
      img,
      0,
      edge === 'top' ? 0 : height - band,
      width,
      band,
      0,
      0,
      COLUMNS,
      1
    )
    const px = ctx.getImageData(0, 0, COLUMNS, 1).data
    let red = 0
    let green = 0
    let blue = 0
    let alpha = 0
    for (let i = 0; i < COLUMNS; i++) {
      red += px[i * 4]
      green += px[i * 4 + 1]
      blue += px[i * 4 + 2]
      alpha += px[i * 4 + 3]
    }
    // A strip that is mostly transparent has no colour to continue: the picture's own backdrop
    // shows through there, so the caption keeps the sheet's colour instead.
    if (alpha / COLUMNS < 128) return null
    const r = Math.round(red / COLUMNS)
    const g = Math.round(green / COLUMNS)
    const b = Math.round(blue / COLUMNS)
    return {
      background: `rgb(${r}, ${g}, ${b})`,
      foreground: readableOn(r, g, b)
    }
  } catch {
    // The canvas is tainted: the picture could not be read back, so nothing is guessed.
    return null
  }
}
