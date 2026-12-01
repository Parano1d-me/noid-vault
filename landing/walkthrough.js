const guide = document.getElementById('vault-flow');
const guideMotion = {
  dial: [{transform:'rotate(-70deg)'}, {transform:'rotate(0deg)'}],
  drop: [{transform:'translateY(-5px)',opacity:0.25}, {transform:'translateY(0)',opacity:1}],
  check: [{strokeDasharray:'1',strokeDashoffset:'1'}, {strokeDasharray:'1',strokeDashoffset:'0'}],
  slide: [{transform:'translateX(-4px)',opacity:0.25}, {transform:'translateX(0)',opacity:1}],
};
const reducedGuideMotion = matchMedia('(prefers-reduced-motion: reduce)');
function animateGuide() {
  for (const [index, step] of Array.from(guide.children).entries()) {
    step.getAnimations({subtree:true}).forEach(animation => animation.cancel());
    if (reducedGuideMotion.matches) continue;
    const timing = {duration:1000, delay:index*850, easing:'ease-out'};
    step.animate([{backgroundColor:'#e3f3c1'}, {backgroundColor:'transparent'}],timing);
    const glyph = step.querySelector('.guide-icon');
    glyph.querySelector('.guide-detail').animate(guideMotion[glyph.dataset.motion],timing);
  }
}
reducedGuideMotion.addEventListener('change', () => {
  if (reducedGuideMotion.matches) animateGuide();
});
document.getElementById('replay-guide').onclick = animateGuide;
const guideObserver = new IntersectionObserver(entries => {
  if (entries.some(entry => entry.isIntersecting)) { animateGuide(); guideObserver.disconnect(); }
});
guideObserver.observe(guide);
