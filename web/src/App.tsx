import { useEffect, useState } from 'react';
import Home from './screens/Home';
import NewSession from './screens/NewSession';
import Chat from './screens/Chat';

// ponytail: hash routing for three screens; add a router when nested routes show up.
const useHash = () => {
  const [h, setH] = useState(location.hash);
  useEffect(() => {
    const on = () => setH(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return h;
};

export default function App() {
  const h = useHash();
  const chat = h.match(/^#\/s\/([\w-]+)/);
  return (
    <div className="mx-auto h-full max-w-[600px] bg-ivory">
      {chat ? <Chat id={chat[1]} /> : h === '#/new' ? <NewSession /> : <Home />}
    </div>
  );
}
