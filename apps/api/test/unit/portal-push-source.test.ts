import { PortalPushSource } from '../../src/services/portal-push-source';
const item = { occurrence_id:'occ1',course_id:'c1',source:'calendar',source_id:'1',starts_at:'2026-01-01T00:00:00Z',ends_at:'2026-01-01T01:00:00Z',all_day:false,status:'confirmed',version:1,context_code:'course_c1',section_id:null,group_id:null,updated_at:'2025-12-01T00:00:00Z', title:'Clase de prueba' };
const response = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
describe('PortalPushSource', () => {
  it('parses S9 occurrence envelope and sends Bearer auth', async () => {
    let auth = '';
    const client = new PortalPushSource({ baseUrl:'https://portal.invalid/', serviceToken:'test-token', fetchImpl:(async (_url,init) => { auth = (init?.headers as Record<string,string>).authorization ?? ''; return response(200,{items:[item],next_cursor:null}); }) as typeof fetch });
    expect(await client.fetchOccurrences(new Date('2025-12-01Z'),new Date('2026-02-01Z'))).toEqual([item]);
    expect(auth).toBe('Bearer test-token');
  });
  it('maps bad status, malformed responses and network errors without exposing token', async () => {
    const denied = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'secret-token',fetchImpl:(async()=>response(503,{})) as typeof fetch});
    await expect(denied.fetchOccurrences(new Date(),new Date())).rejects.toMatchObject({message:'canvas_api_503'});
    const bad = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'secret-token',fetchImpl:(async()=>response(200,{items:[{}]})) as typeof fetch});
    await expect(bad.fetchOccurrences(new Date(),new Date())).rejects.toMatchObject({message:'canvas_api_invalid_response'});
    const network = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'secret-token',fetchImpl:(async()=>{throw new Error('secret-token network');}) as typeof fetch});
    await expect(network.fetchOccurrences(new Date(),new Date())).rejects.toMatchObject({message:'canvas_api_error'});
  });
  it('rejects identifier strings that cannot be represented exactly by the scheduler', async () => {
    const client = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'test-token',fetchImpl:(async()=>response(200,{course_id:'c1',occurrence_id:null,restriction:'course',eligible:[{canvas_user_id:'9007199254740993',enrollment_state:'active',section_ids:[],group_ids:[]}],unresolved_restriction:false,generated_at:'2026-01-01T00:00:00Z'})) as typeof fetch});
    await expect(client.getAudiences('c1')).rejects.toMatchObject({message:'canvas_api_invalid_response'});
  });
  it('accepts canonical c-prefixed course ids and safely represented numeric identifiers', async () => {
    const audience = {course_id:'c-10',occurrence_id:null,restriction:'course',eligible:[{canvas_user_id:'9007199254740991',enrollment_state:'active',section_ids:[],group_ids:[]}],unresolved_restriction:false,generated_at:'2026-01-01T00:00:00Z'};
    const client = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'test-token',fetchImpl:(async()=>response(200,audience)) as typeof fetch});
    expect(await client.getAudiences('c-10')).toMatchObject({course_id:'c-10',eligible:[{canvas_user_id:Number.MAX_SAFE_INTEGER}]});
  });
  it('accepts null ends_at and rejects an invalid ends_at', async () => {
    const client = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'test-token',fetchImpl:(async()=>response(200,{items:[{...item,ends_at:null}],next_cursor:null})) as typeof fetch});
    await expect(client.fetchOccurrences(new Date('2025-12-01Z'),new Date('2026-02-01Z'))).resolves.toEqual([{...item,ends_at:null}]);
    const invalid = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'test-token',fetchImpl:(async()=>response(200,{items:[{...item,ends_at:'not-a-date'}],next_cursor:null})) as typeof fetch});
    await expect(invalid.fetchOccurrences(new Date('2025-12-01Z'),new Date('2026-02-01Z'))).rejects.toMatchObject({message:'canvas_api_invalid_response'});
  });
  it('requests corrected course/occurrence audience shape and preserves unresolved restriction', async () => {
    let requested = '';
    const audience = {course_id:'c1',occurrence_id:'o1',restriction:'unresolved',eligible:[],unresolved_restriction:true,generated_at:'2026-01-01T00:00:00Z'};
    const client = new PortalPushSource({baseUrl:'https://portal.invalid',serviceToken:'test-token',fetchImpl:(async(url)=>{requested=String(url);return response(200,audience);}) as typeof fetch});
    expect(await client.getAudiences('c1','o1')).toEqual(audience);
    expect(requested).toContain('course_id=c1');
    expect(requested).toContain('occurrence_id=o1');
  });
});
