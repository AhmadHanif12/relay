import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from 'motion/react';
import { Toaster } from 'sonner';
import Home, { Resume } from './screens/Home';
import NewSession from './screens/NewSession';
import Chat from './screens/Chat';
import Machines from './screens/Machines';
import { spring } from './motion';
import { startNotices } from './notices';
import { useDark } from './theme';

startNotices();

// ponytail: hash routing for three screens; add a router when nested routes show up.
// View Transitions API skipped on purpose: Motion already drives these transitions and stacking both double-animates.
const useHash = () => {
  const [h, setH] = useState(location.hash);
  useEffect(() => {
    const on = () => setH(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return h;
};

// #/m/<machine>/s/<id>, or legacy #/s/<id> on the default machine. ponytail: parent<->child hops both slide as a push.
const CHAT = /^#\/(?:m\/([\w-]+)\/)?s\/([\w-]+)/;
const isNew = (h: string) => h === '#/new' || h.startsWith('#/new?');
const depth = (h: string) => (CHAT.test(h) || isNew(h) || h === '#/machines' || h === '#/resume' ? 1 : 0);

// Push slides in from the right over a parallaxed screen; pop reverses it.
const screen = {
  enter: (dir: number) => ({ x: dir >= 0 ? '100%' : '-28%', opacity: dir >= 0 ? 1 : 0.7, zIndex: dir >= 0 ? 2 : 0 }),
  center: { x: 0, opacity: 1, zIndex: 1 },
  exit: (dir: number) => ({ x: dir >= 0 ? '-28%' : '100%', opacity: dir >= 0 ? 0.7 : 1, zIndex: dir >= 0 ? 0 : 2 }),
};

export default function App() {
  const h = useHash();
  const dark = useDark();
  const prev = useRef(h);
  const dir = depth(h) - depth(prev.current) || (h === prev.current ? 0 : 1);
  useEffect(() => { prev.current = h; }, [h]);
  const chat = h.match(CHAT);
  const key = chat ? `m/${chat[1] ?? ''}/s/${chat[2]}` : isNew(h) ? '#/new' : h === '#/machines' || h === '#/resume' ? h : 'home';

  return (
    <MotionConfig reducedMotion="user" transition={spring}>
      <LayoutGroup>
        <div className="relative mx-auto h-full max-w-[600px] overflow-hidden bg-ivory">
          <AnimatePresence initial={false} custom={dir}>
            <motion.div key={key} custom={dir} variants={screen} initial="enter" animate="center" exit="exit"
              className="absolute inset-0 bg-ivory shadow-[-12px_0_32px_rgb(var(--shadow-color)/.06)] will-change-transform">
              {chat ? <Chat mid={chat[1]} id={chat[2]} /> : isNew(h) ? <NewSession /> : h === '#/machines' ? <Machines /> : h === '#/resume' ? <Resume /> : <Home />}
            </motion.div>
          </AnimatePresence>
        </div>
      </LayoutGroup>
      <Toaster theme={dark ? 'dark' : 'light'} position="top-center" offset={12} mobileOffset={12}
        toastOptions={{ className: '!rounded-2xl !border-line !bg-surface !font-sans !text-ink !shadow-[0_8px_24px_rgb(var(--shadow-color)/.08)]' }} />
    </MotionConfig>
  );
}
