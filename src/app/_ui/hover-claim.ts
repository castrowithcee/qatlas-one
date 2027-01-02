/** Where a card takes the place of an explanation, see tooltips.tsx. Nowhere while no cards are watched for. */
let claims: (element: Element) => boolean = () => false;

export const hasHoverCard = (element: Element) => claims(element);

export function claimHover(claim: (element: Element) => boolean): () => void {
  claims = claim;
  return () => void (claims = () => false);
}
