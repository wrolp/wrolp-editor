/**
 * Where the stacked gallery puts a picture's number and name.
 *
 * Two forms, one choice: a tooltip that appears while the pointer is over a picture, at one of
 * its four corners, or a caption line that stays on the column, above or below the picture and
 * aligned to one of three edges. The settings file carries these names, so they are stable
 * across releases; the backend keeps the same list and reads anything else as the default.
 */
export type StackLabelPlace =
  | 'tooltip-tl'
  | 'tooltip-tr'
  | 'tooltip-bl'
  | 'tooltip-br'
  | 'above-left'
  | 'above-center'
  | 'above-right'
  | 'below-left'
  | 'below-center'
  | 'below-right'

/** The default place, and where an unknown value lands: a caption line above the picture, left. */
export const STACK_LABEL_DEFAULT: StackLabelPlace = 'above-left'

/** Every place, in the order the settings offer them, grouped the way they are read. */
export const STACK_LABEL_GROUPS: readonly {
  /** The part of the translation key naming the group: tooltip | above | below. */
  key: string
  places: readonly StackLabelPlace[]
}[] = [
  {
    key: 'tooltip',
    places: ['tooltip-tl', 'tooltip-tr', 'tooltip-bl', 'tooltip-br']
  },
  {
    key: 'above',
    places: ['above-left', 'above-center', 'above-right']
  },
  {
    key: 'below',
    places: ['below-left', 'below-center', 'below-right']
  }
]

/** What the gallery draws for a stored value, including one this build does not know. */
export function stackLabelPlaceOf(value: string): StackLabelPlace {
  for (const group of STACK_LABEL_GROUPS) {
    for (const place of group.places) {
      if (place === value) return place
    }
  }
  return STACK_LABEL_DEFAULT
}

/**
 * How one place draws the label: a tooltip on hover, or a caption line that is always there —
 * and for the line, whether it sits above the picture. Which edge it lines up with is carried
 * by the place name itself, so the stylesheet reads it straight off the element.
 */
export interface StackLabelForm {
  /** A tooltip on hover when true; a caption line that is always there when false. */
  tooltip: boolean
  /** For a caption line: above the picture when true, below it when false. */
  above: boolean
}

export function stackLabelForm(place: StackLabelPlace): StackLabelForm {
  return {
    tooltip: place.startsWith('tooltip-'),
    above: place.startsWith('above-')
  }
}
