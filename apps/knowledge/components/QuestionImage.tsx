/**
 * A question's picture: an https image on another site (sent no Referer), SVG code as a data: URL in an <img> (never
 * as markup, so nothing in it can run), or an uploaded image served by /media.
 *
 * SVG code is a diagram drawn for a light page (dark lines and text, light or no fills; the AI is asked for exactly
 * that). Inside an <img> it can't see the page's theme (currentColor is always black there), so in dark mode the
 * page shows it with light and dark swapped (globals.css, `.question-image.svg-code`). Photos and uploads are shown as
 * they are.
 */
import type { QuestionImage as Image } from "@/lib/assessment-core";
import { svgDataUrl } from "@/lib/media/validate";

export const questionImageSrc = (image: Image) =>
  image.assetId ? `/media/${image.assetId}` : image.url || (image.svg ? svgDataUrl(image.svg) : "");

/** Whether the picture is SVG code (the one kind the dark theme adapts). */
export const isSvgCode = (image: Image) => !image.assetId && !image.url && Boolean(image.svg);

export function QuestionFigure({
  src,
  alt,
  svgCode,
  preview,
}: {
  src: string;
  alt: string;
  svgCode: boolean;
  preview?: boolean;
}) {
  const cls = ["question-image", svgCode ? "svg-code" : "", preview ? "preview" : ""].filter(Boolean).join(" ");
  return (
    <figure className={cls} data-testid="question-image">
      <img src={src} alt={alt} decoding="async" loading={preview ? undefined : "lazy"} referrerPolicy="no-referrer" />
    </figure>
  );
}

export function QuestionImage({ image }: { image: Image }) {
  const src = questionImageSrc(image);
  if (!src) return null;
  return <QuestionFigure src={src} alt={image.alt} svgCode={isSvgCode(image)} />;
}
