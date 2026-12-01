use parano1dx_vault_auth::{stream as new,stream_reference as old};
use std::{env,fs,path::Path};
fn digest(s:&str)->[u8;32] {
    assert_eq!(s.len(),64);
    core::array::from_fn(|i|u8::from_str_radix(&s[2*i..2*i+2],16).unwrap())
}
fn main() {
    let a:Vec<_>=env::args().collect();
    let dir=Path::new(&a[1]);let request=digest(&a[2]);let context=digest(&a[3]);let commitment=digest(&a[4]);
    let base=fs::read(dir.join("stream-base.bin")).unwrap();
    for split in [1,31,64,960,3500] {
        let mut reference=old::prepare_deferred(&base,request,context,commitment).unwrap();
        let mut candidate=new::prepare_deferred(&base,request,context,commitment).unwrap();
        let mut previous=vec![0;old::QUERY_BYTES];
        let mut witness=vec![0;new::QUERY_BYTES];
        for index in 0..64 {
            let delta=fs::read(dir.join(format!("stream-delta-{index:02}.bin"))).unwrap();
            let expected=old::expand_delta(&reference,index,&previous,&delta).unwrap();
            let total=new::begin_delta(&candidate,index,&mut witness,&delta[..12]).unwrap();
            assert_eq!(total,delta.len()-12);
            for (i,chunk) in delta[12..].chunks(split).enumerate() {
                new::write_delta(&mut witness,&delta[..12],i*split,chunk).unwrap();
            }
            assert_eq!(witness,expected,"query {index} split {split}");
            new::finish_query(&mut candidate,index,&witness).unwrap();
            let mut batch=vec![1];batch.extend((delta.len() as u16).to_le_bytes());batch.extend(&delta);
            let (checked,next)=old::check_delta_batch(&mut reference,index,&previous,&batch,1).unwrap();
            assert_eq!(next,index+1);assert_eq!(checked,witness);previous=checked;
            candidate=new::QueryCache::read(&candidate.encode()).unwrap();
        }
    }
    // Both implementations must reject a changed initial statement.
    let mut wrong=request;wrong[0]^=1;
    assert!(old::prepare_deferred(&base,wrong,context,commitment).is_err());
    assert!(new::prepare_deferred(&base,wrong,context,commitment).is_err());
    println!("Passed 320 query equivalence checks across five chunk boundaries; compact-cache round trips and statement rejection passed.");
}
