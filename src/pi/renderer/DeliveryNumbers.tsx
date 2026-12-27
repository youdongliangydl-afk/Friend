import { numericParts } from './delivery-reader';

export function LinkedNumbers({
  text,
  inspect,
}: {
  text: string;
  inspect: (value: string, trigger: HTMLButtonElement) => void;
}) {
  return numericParts(text).map((part, index) =>
    part.number ? (
      <button
        key={index}
        type="button"
        className="fr-number"
        data-review-number={part.text}
        title={'查看 ' + part.text + ' 的依据'}
        aria-label={'核对 ' + part.text}
        onClick={(e) => inspect(part.text, e.currentTarget)}
      >
        {part.text}
      </button>
    ) : (
      part.text
    ),
  );
}
