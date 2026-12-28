// 后台各页（统计、每日对比、路线）：进下一页从右边滑进来；返回时这一页往右滑走，上一页从左边回来。
// 手机的返回键也一样。浏览器不支持就照常换页，没有动画。
(() => {
  const FLAG = 'navBack';
  const css = document.createElement('style');
  css.textContent = `@view-transition{navigation:auto}
::view-transition-old(root),::view-transition-new(root){mix-blend-mode:normal;animation-duration:.34s;animation-timing-function:cubic-bezier(.2,.8,.2,1);animation-fill-mode:both}
::view-transition-old(root){animation-name:nav-out-l}
::view-transition-new(root){animation-name:nav-in-r;box-shadow:-8px 0 24px rgba(0,0,0,.12)}
html:active-view-transition-type(back)::view-transition-old(root){animation-name:nav-out-r;z-index:2;box-shadow:-8px 0 24px rgba(0,0,0,.12)}
html:active-view-transition-type(back)::view-transition-new(root){animation-name:nav-in-l;box-shadow:none}
@keyframes nav-in-r{from{transform:translateX(100%)}}
@keyframes nav-out-l{to{transform:translateX(-30%);filter:brightness(.92)}}
@keyframes nav-in-l{from{transform:translateX(-30%);filter:brightness(.92)}}
@keyframes nav-out-r{to{transform:translateX(100%)}}
@media (prefers-reduced-motion:reduce){::view-transition-group(*),::view-transition-old(*),::view-transition-new(*){animation:none!important}}`;
  document.head.appendChild(css);

  // going back: the phone's back key (Navigation API), or a 返回 link on the page
  const backward = (act) => {
    try { if (act && act.navigationType === 'traverse' && act.entry && act.from) return act.entry.index < act.from.index; } catch (e) {}
    return sessionStorage.getItem(FLAG) === '1';
  };
  addEventListener('pageswap', (e) => { if (e.viewTransition && backward(e.activation)) e.viewTransition.types.add('back'); });
  addEventListener('pagereveal', (e) => {
    if (e.viewTransition && backward(window.navigation && navigation.activation)) e.viewTransition.types.add('back');
    sessionStorage.removeItem(FLAG);
  });

  // <a data-back href="…">: back to the page before when it was one of ours, else open the link (it still slides as going back)
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[data-back]'); if (!a) return;
    e.preventDefault();
    sessionStorage.setItem(FLAG, '1');
    let ours = false; try { ours = !!document.referrer && new URL(document.referrer).origin === location.origin; } catch (err) {}
    if (ours && history.length > 1) history.back(); else location.href = a.href;
  });
})();
