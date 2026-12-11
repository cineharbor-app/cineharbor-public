/** "**x**" → bold, kept left-to-right (button and menu names as the app or browser shows them). */
export function rich(text: string) {
  return text.split(/\*\*(.+?)\*\*/g).map((part, i) =>
    i % 2 ? (
      <b key={i} className="font-semibold">
        <bdi>{part}</bdi>
      </b>
    ) : (
      part
    ),
  );
}
