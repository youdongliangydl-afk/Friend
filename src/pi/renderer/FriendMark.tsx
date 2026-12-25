export function FriendMark({ size = 22 }: { size?: number }) {
  return (
    <img className="pi-brand-mark" src="./friend.svg" width={size} height={size} alt="" draggable={false} />
  );
}
