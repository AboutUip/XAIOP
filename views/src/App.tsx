import { useEffect } from 'react';
import { LocaleProvider } from './i18n/LocaleContext';
import { Backdrop } from './components/Backdrop';
import { Nav } from './components/Nav';
import { Hero } from './components/Hero';
import { WhySection } from './components/WhySection';
import { Playground } from './components/Playground';
import { NotSection } from './components/NotSection';
import { ProtocolSection } from './components/ProtocolSection';
import { SdkSection } from './components/SdkSection';
import { ScenariosSection } from './components/ScenariosSection';
import { VersionsSection } from './components/VersionsSection';
import { ResearchSection } from './components/ResearchSection';
import { FinalCta } from './components/FinalCta';
import { Footer } from './components/Footer';

/** The app renders on the client, so a deep link like /#sdk has no target yet when the browser first looks for it. */
function useHashScroll() {
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!id) return;
    const target = document.getElementById(id);
    if (target) target.scrollIntoView({ block: 'start' });
  }, []);
}

export function App() {
  useHashScroll();

  return (
    <LocaleProvider>
      <Backdrop />
      <Nav />
      <main>
        <Hero />
        <WhySection />
        <Playground />
        <NotSection />
        <ProtocolSection />
        <SdkSection />
        <ScenariosSection />
        <VersionsSection />
        <ResearchSection />
        <FinalCta />
      </main>
      <Footer />
    </LocaleProvider>
  );
}
