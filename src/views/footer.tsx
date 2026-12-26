/** @jsxImportSource hono/jsx */
export const SiteFooter = () => <footer class="site-footer">
  <div class="footer-content">
    <div class="footer-intro"><a class="footer-brand" href="https://repasscloud.com"><img src="/assets/brand.svg" alt="" width="34" height="34" loading="lazy" />RePass Cloud</a><p>Software licences, invoices and downloads in one place.</p></div>
    <nav class="footer-nav" aria-label="Footer"><h2>Your account</h2><a href="/store">Browse software</a><a href="/portal">Manage my licences</a><a href="https://repasscloud.com/contact/">Contact support</a></nav>
    <div class="footer-payments"><h2>Payments</h2><a class="stripe-badge" href="https://stripe.com" rel="noopener noreferrer"><img class="on-light" src="/assets/powered-by-stripe-blurple.svg" width="150" height="34" alt="Powered by Stripe" loading="lazy" /><img class="on-dark" src="/assets/powered-by-stripe-white.svg" width="150" height="34" alt="Powered by Stripe" loading="lazy" /></a><p>Promotion codes can be entered at checkout.</p></div>
  </div>
  <div class="footer-bottom"><span>© {new Date().getUTCFullYear()} RePass Cloud Pty Ltd.</span><nav aria-label="Legal"><a href="https://repasscloud.com/legal/privacy-policy/">Privacy</a><a href="https://repasscloud.com/legal/terms-of-service/">Terms</a><a href="https://repasscloud.com/legal/refund-policy/">Refunds</a></nav></div>
</footer>;
