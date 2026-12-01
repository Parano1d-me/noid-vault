// An educational illustration. It never reads wallet secrets or transaction data.
export function initProofGuide({isBase}) {
  const panel=document.getElementById('vault-guide');
  const network=isBase?'Base':'Solana', logo=isBase?'base-mark.png':'solana-mark.svg';
  const preference='noid.vault.walkthrough.dismissed';
  const motion=matchMedia('(prefers-reduced-motion: reduce)');
  const steps=[
    ['Approve on your device','Your passkey unlocks the secret used to authorize your vault.'],
    ['Build a NOID proof','Hash-based cryptography proves ownership without revealing that secret.'],
    ['Verify and send','Your '+network+' vault checks the NOID proof and sends the approved payment.'],
  ];
  const captions=[
    ['Your secret stays on this device.','You review the payment and approve with your passkey.'],
    ['The proof travels. The secret stays private.','Your device builds a NOID proof for this payment using hash-based cryptography.'],
    ['Proof verified. Payment sent.','Your '+network+' vault checks the NOID proof before sending the payment you approved.'+(!isBase?' A second NOID proof authorizes the approved fee from your vault.':'')],
  ];
  panel.classList.add('proof-guide');
  panel.innerHTML=`
    <div class="proof-guide-heading">
      <div><p class="proof-eyebrow">NOID HASH-BASED PROTECTION</p><h2 id="guide-title">Prove ownership. Keep the secret.</h2>
        <p class="proof-intro">A NOID proof stands between your funds and a withdrawal.</p></div>
      <div class="proof-guide-controls">
        <button type="button" id="pause-guide" class="quiet" aria-label="Play animation">Play</button>
        <button type="button" id="replay-guide" class="quiet">Replay</button>
        <button type="button" id="dismiss-guide" class="icon-button" aria-label="Dismiss vault walkthrough">&times;</button>
      </div>
    </div>
    <div class="proof-stage" data-phase="0">
      <div class="proof-scene" aria-hidden="true">
        <div class="proof-track"><i class="proof-packet packet-one"></i><i class="proof-packet packet-two"></i></div>
        <div class="proof-station proof-device">
          <span class="proof-station-label">YOUR DEVICE</span>
          <svg viewBox="0 0 120 120" class="proof-device-art" fill="none" stroke="currentColor" stroke-width="2.5">
            <rect x="18" y="13" width="84" height="75" rx="10" class="proof-device-frame"/>
            <path d="M18 29h84M28 21h1m7 0h1m7 0h1M12 95h96l-6 9H18z"/>
            <rect x="43" y="50" width="34" height="26" rx="6" class="proof-secret-lock"/>
            <path d="M50 50v-8a10 10 0 0 1 20 0v8"/>
            <circle cx="60" cy="62" r="3" fill="currentColor" stroke="none"/><path d="M60 64v5"/>
          </svg>
          <span class="proof-secret-dots">&bull; &bull; &bull; &bull; &bull; &bull;</span>
          <strong>Private secret</strong><small>Stays on your device</small>
        </div>
        <div class="proof-station proof-engine">
          <span class="proof-station-label">HASH &amp; PROVE</span>
          <div class="proof-engine-art">
            <div class="proof-orbit orbit-one"></div><div class="proof-orbit orbit-two"></div>
            <div class="proof-hash h1">7a3f</div><div class="proof-hash h2">c9e2</div><div class="proof-hash h3">04bd</div><div class="proof-hash h4">f186</div>
            <div class="proof-noid-core"><img src="noid-logo.png" width="70" height="70" alt=""></div>
          </div>
          <strong>NOID proof</strong><small>Built on your device</small>
        </div>
        <div class="proof-station proof-verifier">
          <span class="proof-station-label"><img src="${logo}" width="16" height="16" alt="">${network.toUpperCase()} VAULT</span>
          <svg viewBox="0 0 120 120" class="proof-vault-art" fill="none" stroke="currentColor" stroke-width="2.5">
            <rect x="18" y="16" width="84" height="88" rx="12" class="proof-vault-case"/>
            <rect x="29" y="28" width="62" height="64" rx="7"/><path d="M14 36h10m-10 45h10"/>
            <g class="proof-vault-dial"><circle cx="61" cy="60" r="17"/><path d="M61 43v17l14 9m-14-9-14 9"/></g>
            <g class="proof-vault-check"><circle cx="61" cy="60" r="20"/><path pathLength="1" d="m50 60 7 7 16-17"/></g>
          </svg>
          <strong class="proof-verdict">Proof required</strong><small class="proof-verdict-detail">Funds stay locked</small>
        </div>
      </div>
      <div class="proof-caption"><span class="proof-phase-number">01 / 03</span><div><h3></h3><p></p></div><span class="proof-illustration">How it works<br>Illustration</span></div>
    </div>
    <ol class="proof-story" id="vault-flow">${steps.map(([title,copy],i)=>`<li><button type="button" data-proof-step="${i}" aria-label="Step ${i+1}: ${title}"><span class="proof-step-count">0${i+1}</span><b>${title}</b></button><p>${copy}</p></li>`).join('')}</ol>
    <div class="proof-security-note">
      <svg viewBox="0 0 32 36" aria-hidden="true"><path d="M16 2 29 7v10c0 8-7 14-13 17C10 31 3 25 3 17V7z"/><path d="M12 12h10m-12 6h10m-5-10-4 16m12-16-4 16"/></svg>
      <div><h3>Built for quantum-resistant authorization</h3><p>Vault ownership is checked with a hash-based NOID proof, designed to resist quantum attacks on elliptic-curve signatures. ${network} still provides the underlying network security.</p></div>
    </div>`;
  const stage=panel.querySelector('.proof-stage'),buttons=[...panel.querySelectorAll('[data-proof-step]')];
  const play=panel.querySelector('#pause-guide'),replay=panel.querySelector('#replay-guide');
  const times=[0,3400,7800],total=12600;
  let phase=0,running=false,elapsed=0,startedAt=0,started=false,timers=[],hashTimer;
  const hashLabels=[...panel.querySelectorAll('.proof-hash')],demoHashes=['7a3f','c9e2','04bd','f186','a72c','8d03','b15e','6fa9'];
  function hashMotion(){
    clearInterval(hashTimer);
    if(running&&phase===1&&!motion.matches){let frame=0;hashTimer=setInterval(()=>{hashLabels.forEach((e,i)=>e.textContent=demoHashes[(frame+i)%demoHashes.length]);frame++;},260);}
  }
  function clear(){timers.forEach(clearTimeout);timers=[];clearInterval(hashTimer);}
  function show(index){
    phase=index;stage.dataset.phase=String(index);
    panel.querySelector('.proof-phase-number').textContent='0'+(index+1)+' / 03';
    panel.querySelector('.proof-caption h3').textContent=captions[index][0];
    panel.querySelector('.proof-caption p').textContent=captions[index][1];
    panel.querySelector('.proof-verdict').textContent=['Proof required','Proof required','Payment sent'][index];
    panel.querySelector('.proof-verdict-detail').textContent=['Funds stay locked','Funds stay locked','Verified on '+network][index];
    buttons.forEach((b,i)=>{b.setAttribute('aria-current',i===index?'step':'false');b.closest('li').classList.toggle('is-current',i===index);});
    hashMotion();
  }
  function paintPlay(){
    stage.classList.toggle('is-playing',running);
    play.textContent=running?'Pause':'Play';play.setAttribute('aria-label',running?'Pause animation':'Play animation');
    play.hidden=replay.hidden=motion.matches;
  }
  function pause(){if(running)elapsed=Math.min(total,elapsed+performance.now()-startedAt);running=false;clear();paintPlay();}
  function run(reset=false){
    if(motion.matches||panel.hidden)return;
    pause();if(reset||elapsed>=total){elapsed=0;show(0);}
    started=true;running=true;startedAt=performance.now();paintPlay();hashMotion();
    times.forEach((t,i)=>{if(t>elapsed)timers.push(setTimeout(()=>show(i),t-elapsed));});
    timers.push(setTimeout(()=>{elapsed=total;running=false;clear();paintPlay();},total-elapsed));
  }
  play.onclick=()=>running?pause():run();replay.onclick=()=>run(true);
  buttons.forEach((b,i)=>b.onclick=()=>{pause();elapsed=times[i];show(i);started=true;});
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries){if(entry.isIntersecting&&!started&&!motion.matches)run();else if(!entry.isIntersecting&&running)pause();}
  },{threshold:0.25});
  panel.hidden=localStorage.getItem(preference)==='1';
  show(0);paintPlay();if(!panel.hidden)observer.observe(stage);
  const opener=document.getElementById('open-guide');
  opener.setAttribute('aria-expanded',String(!panel.hidden));
  opener.onclick=()=>{
    pause();observer.disconnect();elapsed=0;started=false;show(0);
    localStorage.removeItem(preference);panel.hidden=false;
    opener.setAttribute('aria-expanded','true');
    const heading=panel.querySelector('#guide-title');heading.tabIndex=-1;
    heading.focus({preventScroll:true});
    panel.scrollIntoView({behavior:motion.matches?'instant':'smooth',block:'start'});
    observer.observe(stage);
  };
  motion.addEventListener('change',()=>{pause();paintPlay();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();});
  panel.querySelector('#dismiss-guide').onclick=()=>{
    pause();observer.disconnect();panel.hidden=true;localStorage.setItem(preference,'1');
    opener.setAttribute('aria-expanded','false');opener.focus({preventScroll:true});
  };
}
