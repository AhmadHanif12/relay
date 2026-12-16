// Stroke icons from the approved mock.
const I = ({ d, size = 20, w = 1.75 }: { d: string; size?: number; w?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={w}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
export const Spark = (p: { size?: number }) => <I d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" w={2} {...p} />;
export const Plus = (p: { size?: number }) => <I d="M12 5v14M5 12h14" w={2} {...p} />;
export const Back = () => <I d="M15 6l-6 6 6 6" size={22} />;
export const Close = () => <I d="M6 6l12 12M18 6L6 18" size={22} />;
export const Chat = () => <I d="M4 6a2 2 0 012-2h12a2 2 0 012 2v9a2 2 0 01-2 2H9l-5 4z" size={18} />;
export const Folder = () => <I d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z" size={18} />;
export const Up = () => <I d="M12 19V5M5 12l7-7 7 7" size={18} w={2.25} />;
export const Arrow = () => <I d="M5 12h14M13 6l6 6-6 6" size={18} w={2} />;
export const Chevron = () => <I d="M9 6l6 6-6 6" size={16} w={2} />;
export const Terminal = () => <I d="M4 17l6-5-6-5M12 19h8" size={15} w={2} />;
export const File = () => <I d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5" size={15} w={2} />;
export const Stop = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>;
export const Trash = () => <I d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 001 1h8a1 1 0 001-1l1-12M9 7V4h6v3" size={18} />;
export const Archive = () => <I d="M3 5h18v4H3zM5 9v10a1 1 0 001 1h12a1 1 0 001-1V9M10 13h4" size={18} />;
export const Check = () => <I d="M5 12.5l4.5 4.5L19 7.5" size={18} w={2.25} />;
export const Server = () => <I d="M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01" size={21} />;
export const Copy = () => <I d="M9 9h10v10H9zM5 15V5h10" size={17} />;
export const Image = () => <I d="M4 5h16v14H4zM4 16l4.5-4.5 3.5 3.5 2.5-2.5L20 18M15.5 9.5h.01" size={20} />;
export const Clip = () => <I d="M20 11.5l-8.1 8.1a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4L15 7" size={20} />;
export const Pencil = () => <I d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" size={18} />;
export const Mic = () => <I d="M9 6a3 3 0 016 0v5a3 3 0 01-6 0zM5 11a7 7 0 0014 0M12 18v3" size={20} w={2} />;
export const Download = () => <I d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14" size={18} w={2} />;
export const Doc = () => <I d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5M9 13h6M9 17h4" size={19} />;
export const Search = () => <I d="M11 18a7 7 0 110-14 7 7 0 010 14zM16 16l4 4" size={20} />;
export const CaretUp = () => <I d="M6 15l6-6 6 6" size={18} w={2} />;
export const CaretDown = () => <I d="M6 9l6 6 6-6" size={18} w={2} />;
