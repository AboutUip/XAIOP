import { useLocale } from '../i18n/LocaleContext';
import { LINKS } from '../data/links';

export function Footer() {
  const { t } = useLocale();

  return (
    <footer className="footer">
      <div className="container footer-inner">
        <div className="footer-brand">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={22} height={22} />
          <span>XAIOP</span>
        </div>

        <nav className="footer-links">
          {t.footer.links.map((link) => (
            <a key={link.hrefKey} href={LINKS[link.hrefKey]} target="_blank" rel="noreferrer">
              {link.label}
            </a>
          ))}
        </nav>

        <p className="footer-meta faint">
          {t.footer.rights} · {t.footer.note}
        </p>
      </div>
    </footer>
  );
}
