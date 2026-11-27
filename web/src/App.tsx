import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from 'motion/react';
import { Toaster } from 'sonner';
import Home from './screens/Home';
import NewSession from './screens/NewSession';
import Chat from './screens/Chat';
import { spring } from './motion';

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

const depth = (h: string) => (h.startsWith('#/s/') || h === '#/new' ? 1 : 0);

// Push slides in from the right over a parallaxed screen; pop reverses it.
const screen = {
  enter: (dir: number) => ({ x: dir >= 0 ? '100%' : '-28%', opacity: dir >= 0 ? 1 : 0.7, zIndex: dir >= 0 ? 2 : 0 }),
  center: { x: 0, opacity: 1, zIndex: 1 },
  exit: (dir: number) => ({ x: dir >= 0 ? '-28%' : '100%', opacity: dir >= 0 ? 0.7 : 1, zIndex: dir >= 0 ? 0 : 2 }),
};

export default function App() {
  const h = useHash();
  const prev = useRef(h);
  const dir = depth(h) - depth(prev.current) || (h === prev.current ? 0 : 1);
  useEffect(() => { prev.current = h; }, [h]);
  const chat = h.match(/^#\/s\/([\w-]+)/);
  const key = chat ? `s/${chat[1]}` : h === '#/new' ? 'new' : 'home';

  return (
    <MotionConfig reducedMotion="user" transition={spring}>
      <LayoutGroup>
        <div className="relative mx-auto h-full max-w-[600px] overflow-hidden bg-ivory">
          <AnimatePresence initial={false} custom={dir}>
            <motion.div key={key} custom={dir} variants={screen} initial="enter" animate="center" exit="exit"
              className="absolute inset-0 bg-ivory shadow-[-12px_0_32px_rgba(20,20,19,.06)] will-change-transform">
              {chat ? <Chat id={chat[1]} /> : h === '#/new' ? <NewSession /> : <Home />}
            </motion.div>
          </AnimatePresence>
        </div>
      </LayoutGroup>
      <Toaster position="top-center" offset={12} mobileOffset={12}
        toastOptions={{ className: '!rounded-2xl !border-line !bg-white !font-sans !text-ink !shadow-[0_8px_24px_rgba(20,20,19,.08)]' }} />
    </MotionConfig>
  );
}
