추가로 쓸 수 있는 것:
- {"id":"t","type":"timer","label":"시간","max":10,"speed":1,"loop":true}  재생하면 t가 초 단위로 늘어난다(운동, 시간 변화).
- diagram의 layout: cycle은 순환을 원으로, grid는 노드마다 at:[열,행]으로 자리를 정한다. 간선에 dash:true.
  {"type":"diagram","layout":"cycle","nodes":[{"id":"c1","label":"..."},{"id":"c2","label":"..."},{"id":"c3","label":"..."}],"edges":[{"from":"c1","to":"c2"},{"from":"c2","to":"c3"},{"from":"c3","to":"c1"}]}
  {"type":"diagram","layout":"grid","nodes":[{"id":"g1","label":"...","at":[0,0]},{"id":"g2","label":"...","at":[1,0]}],"edges":[{"from":"g1","to":"g2","dash":true}]}
- plot 함수·선분에 width 1~6, dash:true.
  {"type":"timeline","events":[{"time":"1789","label":"...","detail":"...","on":"s==0"}]}
  {"type":"heatmap","rows":["A","B"],"cols":["x","y","z"],"value":"r*a+c","labels":true,"on":"r==0"}
  heatmap은 행렬·확률·주의 가중치. r·c는 행·열 번호라서 heatmap을 쓰면 r·c라는 id를 만들지 않는다. 고정 값이면 value 대신 data:[[1,2,3],[4,5,6]].
  {"type":"scene","w":400,"h":200,"shapes":[{"shape":"rect","x":"20+k*50","y":80,"w":40,"h":40,"label":"@{k}","repeat":"n","as":"k","on":"k==s"},{"shape":"line","x1":200,"y1":20,"x2":"200+120*sin(a/10*sin(t*2))","y2":"20+120*cos(a/10*sin(t*2))","width":2},{"shape":"circle","x":"px","y":150,"r":10,"fill":true,"drag":true},{"shape":"curve","points":[[20,190],[120,150],[220,190]],"dash":true},{"shape":"text","x":10,"y":195,"text":"..."}]}
  scene은 다른 보기로 안 되는 그림(장치, 배치, 운동, 메모리 구조)을 도형으로 그린다. 왼쪽 위가 0, 아래로 y 증가. 도형 rect circle line poly curve text, tone은 ink muted primary tag, width, dash, fill, opacity. repeat는 개수만큼 반복하고 as 이름이 0부터 늘어난다. 도형은 40개, 반복을 펼쳐 200개 이하로.
- text·table·timeline·guide·predict의 글에서 $..$ 안은 수식으로 그려진다. 수식 안의 { }는 LaTeX 그대로이고 값은 @{식}으로 넣는다.
  {"type":"text","text":"$E=\\frac{1}{2}mv^2=@{a*a/2}$ J","tone":"key"}
- predict(결과가 직관과 다를 때만, 고르기 전에는 그림을 가림):
  {"question":"...","options":["...","..."],"answer":1,"explain":"..."}
고르는 법: 과정은 steps + cells·diagram·timeline, 순환은 diagram cycle, 조건 변화는 toggle·choice + diagram·table·text, 수량은 slider + plot·bars, 행렬은 heatmap, 운동·구조는 scene + timer.
